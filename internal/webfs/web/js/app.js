// Hermes Task Board — Vue 3 app bootstrap.
//
// Module graph:
//   app.js                 (this file — global state, root component, router)
//   api.js                 HTTP helper
//   sse.js                 EventSource wrapper
//   i18n.js                reactive lang + t()
//   markdown.js            tiny md → html
//   drag.js                pointer-based card drag
//   sound.js               Web Audio cues
//   pwa.js                 service-worker registration
//   description-editor.js  markdown textarea + image paste/drop
//   event-stream.js        semantic Hermes output
//
// Components defined inline (Options API with template strings, no build step):
//   Card · Column · Board · TaskModal · NewTaskModal · SettingsModal · Login.

import { api } from './api.js';
import { subscribe as sseSubscribe } from './sse.js';
import { initI18n, t, currentLang, setLanguage } from './i18n.js';
import { play as playSound, setPrefs as setSoundPrefs } from './sound.js';
import { registerPWA } from './pwa.js';
import { APP_VERSION } from './version.js';
import { createDragController } from './drag.js';
import { DescriptionEditor } from './description-editor.js';
import { EventStream } from './event-stream.js';
import { renderMarkdown as markdown, renderMarkdown } from './markdown.js';
import { TagInput } from './tag-input.js';
import { DependencyPicker } from './dependency-picker.js';
import { SchedulePicker } from './schedule-picker.js';

registerPWA();

const { createApp, reactive, ref, computed, watch } = Vue;

const COLUMNS = ['draft', 'plan', 'execute', 'verify', 'done', 'archive'];

// Frontend mirror of board.go validTransitions — used by the "Move to"
// dropdown so only legal targets are shown.
const VALID_TRANSITIONS = {
  draft:   ['plan', 'execute', 'archive'],
  plan:    ['execute', 'draft', 'archive'],
  execute: ['verify', 'archive'],
  verify:  ['done', 'execute', 'archive'],
  done:    ['archive', 'verify', 'execute'],
  archive: ['draft', 'plan', 'execute', 'verify', 'done'],
};

// ---------------- Global store ----------------

const state = reactive({
  tasks: [],
  servers: [],
  settings: { scheduler: {}, archive: {}, server: {}, oss: {}, oss_has_secret: false },
  preferences: { language: '', theme: 'dark', sound: { enabled: true, volume: 0.7, events: {} } },
  auth: { logged_in: false, user: null },
  users: [],
  toasts: [],
  openTaskId: null,
  showSettings: false,
  showNewTask: false,
  showHelp: false,
  mobileColumn: 'plan',
  route: location.pathname,
  viewMode: localStorage.getItem('viewMode') || 'board',
});

function toast(msg, kind = 'info') {
  const id = Date.now() + Math.random();
  state.toasts.push({ id, msg, kind });
  setTimeout(() => {
    const idx = state.toasts.findIndex((x) => x.id === id);
    if (idx >= 0) state.toasts.splice(idx, 1);
  }, 4000);
}

async function refreshTasks() {
  try {
    const { tasks } = await api('/api/tasks');
    state.tasks = tasks || [];
  } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
}

async function refreshServers() {
  try {
    const { servers } = await api('/api/servers');
    state.servers = servers || [];
  } catch (e) {}
}

async function refreshSettings() {
  try { state.settings = await api('/api/settings'); } catch (e) {}
}

async function refreshPrefs() {
  try {
    const { preferences } = await api('/api/preferences');
    if (preferences) {
      state.preferences = preferences;
      if (preferences.sound) setSoundPrefs(preferences.sound);
      if (preferences.language) setLanguage(preferences.language);
      applyTheme(preferences.theme || 'dark');
    }
  } catch (e) {}
}

async function refreshAuth() {
  try {
    const r = await api('/api/auth/status');
    state.auth = { logged_in: !!r.logged_in, user: r.user || null };
  } catch (e) { state.auth = { logged_in: false, user: null }; }
}

async function refreshUsers() {
  if (!state.auth.user || !state.auth.user.is_admin) { state.users = []; return; }
  try { const r = await api('/api/users'); state.users = r.users || []; }
  catch (e) {}
}

// Admin-only endpoints (e.g. /api/users, /api/config) return 401/403 for
// regular users — skip them from refreshAll so the main board doesn't
// noisily redirect those users to /login.
async function refreshAll() {
  const jobs = [refreshTasks(), refreshServers(), refreshPrefs(), refreshSettings()];
  if (state.auth.user && state.auth.user.is_admin) {
    jobs.push(refreshUsers());
  }
  await Promise.all(jobs);
}

function applyTheme(theme) {
  const html = document.documentElement;
  html.classList.remove('theme-dark', 'theme-light');
  html.classList.add('theme-' + (theme === 'light' ? 'light' : 'dark'));
}

async function saveTheme(theme) {
  state.preferences.theme = theme;
  applyTheme(theme);
  try { await api('/api/preferences', { method: 'PUT', body: state.preferences }); }
  catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
}

function setViewMode(mode) {
  state.viewMode = mode;
  localStorage.setItem('viewMode', mode);
}

// ---------------- Components ----------------


const Card = {
  props: ['task'],
  emits: ['open'],
  inject: ['drag'],
  template: `
    <div class="card" :data-task-id="task.id"
         :class="cardClasses"
         @pointerdown="onPointerDown"
         @click="onClick">
      <div class="card-title">{{ task.title }}</div>
      <div class="card-meta">
        <span class="priority-badge" :class="'p' + task.priority">P{{ task.priority }}</span>
        <span v-if="task.active_attempts" class="attempt-badge running">▶ {{ task.active_attempts }}</span>
        <span v-else-if="task.attempt_count" class="attempt-badge">{{ task.attempt_count }}</span>
        <span v-for="tag in task.tags" :key="tag" class="tag-chip">{{ tag }}</span>
        <span v-if="task.dependencies && task.dependencies.length" class="tag-chip" :title="$t('card.deps')">⛓ {{ depCount }}</span>
      </div>
    </div>
  `,
  computed: {
    cardClasses() {
      // Decide which "electric chase" border to render, if any:
      //   running     — task has at least one actively-executing attempt.
      //                 Takes priority over verify, because a verify card
      //                 that just got "Run again" has live work on it and
      //                 shouldn't keep the "awaiting review" orange glow.
      //                 Green+red chase.
      //   needs-input — an attempt is blocked on user input, OR the task is
      //                 sitting in Verify awaiting review (and nothing is
      //                 actively running).
      //                 Orange+red chase.
      //   (none)      — static card, no animation.
      const t = this.task;
      const running = (t.active_attempts || 0) > 0;
      const needsInput = (t.needs_input_attempts || 0) > 0 || (!running && t.status === 'verify');
      const c = [];
      if (running) c.push('running');
      else if (needsInput) c.push('needs-input');
      return c;
    },
    depCount() { return (this.task.dependencies || []).length; },
  },
  methods: {
    onPointerDown(e) {
      // Simple immediate-movement drag. Touching a card and moving more
      // than 5 px starts the drag — same on desktop and mobile. The
      // card has touch-action:none in CSS so the browser doesn't steal
      // the touch for scrolling. Page scroll on mobile happens via the
      // 18 px gutter padding on each side of the column and the gap
      // between cards (which both have touch-action:auto).
      this._dragStarted = false;
      this._downX = e.clientX; this._downY = e.clientY;
      const threshold = 5;
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      };
      const onMove = (ev) => {
        const dx = Math.abs(ev.clientX - this._downX);
        const dy = Math.abs(ev.clientY - this._downY);
        if (dx <= threshold && dy <= threshold) return;
        cleanup();
        this._dragStarted = true;
        this.drag.start(e, this.task.id, this.$el);
      };
      const onUp = () => cleanup();
      const onCancel = () => cleanup();
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    onClick(e) {
      // Swallow the synthetic click that browsers fire after a drag ends on
      // the same element — the DOM display style is unreliable here because
      // drag.js already restored it by the time this handler runs.
      if (this._dragStarted) { this._dragStarted = false; return; }
      if (e.target.closest('button, input, textarea')) return;
      this.$emit('open', this.task.id);
    },
  },
};

const Column = {
  components: { Card },
  props: ['status', 'tasks', 'headerAction'],
  emits: ['open-task'],
  data() { return { expanded: false }; },
  computed: {
    emptyIcon() {
      return ({
        draft: '✎', plan: '☷', execute: '▶', verify: '✓', archive: '☐',
      })[this.status] || '•';
    },
    visibleTasks() {
      if (this.expanded || this.tasks.length <= 10) return this.tasks;
      return this.tasks.slice(0, 10);
    },
    hiddenCount() {
      return this.tasks.length - 10;
    },
  },
  // No watcher on tasks — once the user expands a column, it stays
  // expanded regardless of SSE-driven task list refreshes or drags.
  template: `
    <div class="column" :data-status="status">
      <div class="column-header">
        <div class="column-title-row">
          <div class="column-title">{{ $t('col.' + status) }}</div>
          <div class="column-count">{{ tasks.length }}</div>
        </div>
        <div class="column-subtitle">{{ $t('col.desc.' + status) }}</div>
        <div v-if="headerAction" class="column-action">
          <slot name="action"></slot>
        </div>
      </div>
      <div class="column-drop-zone">
        <card v-for="task in visibleTasks" :key="task.id" :task="task" @open="id => $emit('open-task', id)"/>
        <button v-if="!expanded && hiddenCount > 0"
                class="show-more-btn"
                @click="expanded = true">
          ▼ {{ $t('col.show_more', { n: hiddenCount }) }}
        </button>
        <div v-if="!tasks.length" class="empty">
          <div class="empty-icon" aria-hidden="true">{{ emptyIcon }}</div>
          <div class="empty-title">{{ $t('empty.no_tasks') }}</div>
          <div class="empty-hint">{{ $t('empty.hint.' + status) }}</div>
        </div>
      </div>
    </div>
  `,
};

const NewTaskModal = {
  components: { DescriptionEditor, TagInput, DependencyPicker },
  emits: ['close', 'created'],
  data() {
    return {
      form: {
        title: '', description: '', priority: 3, trigger_mode: 'auto',
        preferred_server: '', tags: [], dependencies: [],
      },
      // Auto-fullscreen on phones (< 768 px) to mirror TaskModal's
      // behaviour — the small-window mode wastes too much real
      // estate on a phone for a form-heavy modal.
      fullscreen: false,
    };
  },
  computed: {
    canSave() { return this.form.title.trim().length > 0; },
    depCandidates() { return this.$root.state.tasks; },
  },
  template: `
    <div class="modal-overlay" :class="{ fullscreen: fullscreen }">
      <div class="modal" :class="{ fullscreen: fullscreen }" :style="fullscreen ? '' : 'max-width:640px'">
        <div class="sheet-drag-handle"></div>
        <div class="modal-header">
          <h2>{{ $t('action.new_task') }}</h2>
          <div class="modal-header-actions">
            <button class="ghost fullscreen-toggle" :class="{ active: fullscreen }"
                    :title="$t(fullscreen ? 'action.exit_fullscreen' : 'action.fullscreen')"
                    aria-label="Toggle fullscreen"
                    @click="fullscreen = !fullscreen">
              <svg v-if="!fullscreen" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                      d="M4 8V4h4M16 8V4h-4M4 12v4h4M16 12v4h-4"/>
              </svg>
              <svg v-else viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                      d="M8 4v4H4M12 4v4h4M8 16v-4H4M12 16v-4h4"/>
              </svg>
            </button>
            <button class="ghost close-btn" @click="$emit('close')">✕</button>
          </div>
        </div>
        <div class="modal-body">
          <div class="form-row">
            <label>{{ $t('field.title') }} <span class="required">*</span></label>
            <input type="text" v-model="form.title" :placeholder="$t('placeholder.title')" autofocus>
          </div>
          <div class="form-row">
            <label>{{ $t('field.description') }} <span class="optional">({{ $t('field.optional') }})</span></label>
            <description-editor v-model="form.description" :placeholder="$t('placeholder.description')" :rows="8" :image-upload-enabled="$root.imageUploadEnabled"></description-editor>
          </div>
          <div class="form-inline">
            <div class="form-row" style="flex:1">
              <label>{{ $t('field.priority') }} <span class="optional">({{ $t('field.optional') }})</span></label>
              <select v-model.number="form.priority">
                <option v-for="p in [1,2,3,4,5]" :key="p" :value="p">P{{ p }}</option>
              </select>
            </div>
            <div class="form-row" style="flex:1">
              <label>{{ $t('field.trigger') }} <span class="optional">({{ $t('field.optional') }})</span></label>
              <select v-model="form.trigger_mode">
                <option value="auto">{{ $t('field.trigger.auto') }}</option>
                <option value="manual">{{ $t('field.trigger.manual') }}</option>
              </select>
            </div>
          </div>
          <div class="form-row">
            <label>{{ $t('field.server') }} <span class="optional">({{ $t('field.optional') }})</span></label>
            <select v-model="form.preferred_server">
              <option value="">{{ $t('field.auto_load_balance') }}</option>
              <option v-for="s in $root.state.servers" :key="s.id" :value="s.id">{{ s.name || s.id }} · {{ s.model || s.profile || 'hermes-agent' }}</option>
            </select>
          </div>
          <div class="form-row">
            <label>{{ $t('field.tags') }} <span class="optional">({{ $t('field.optional') }})</span></label>
            <tag-input v-model="form.tags" :placeholder="$t('placeholder.tags')"></tag-input>
          </div>
          <div class="form-row">
            <label>{{ $t('field.dependencies') }} <span class="optional">({{ $t('field.optional') }})</span></label>
            <dependency-picker v-model="form.dependencies" :candidates="depCandidates"></dependency-picker>
          </div>
        </div>
        <div class="modal-footer">
          <button @click="$emit('close')">{{ $t('action.cancel') }}</button>
          <button class="primary" :disabled="!canSave" @click="save">{{ $t('action.save') }}</button>
        </div>
      </div>
    </div>
  `,
  methods: {
    async save() {
      if (!this.canSave) return;
      try {
        const body = {
          title: this.form.title.trim(),
          description: this.form.description,
          priority: this.form.priority,
          trigger_mode: this.form.trigger_mode,
          preferred_server: this.form.preferred_server,
          status: 'draft', // new tasks land in Draft
          tags: this.form.tags,
          dependencies: this.form.dependencies.filter((d) => d.task_id),
        };
        await api('/api/tasks', { method: 'POST', body });
        this.$emit('created');
        this.$emit('close');
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
  },
};

// ---- File upload helpers shared by the chat input ----

const CHAT_HASH_RE = /^([0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const CHAT_UPLOAD_ACCEPT = 'image/*,video/*,audio/*,.pdf,.txt,.md,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.rar,.gz,.tar,.tgz';
const CHAT_UPLOAD_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp',
  '.mp4', '.mov', '.avi', '.webm',
  '.mp3', '.wav', '.m4a', '.flac',
  '.pdf', '.txt', '.md', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.rar', '.gz', '.tar', '.tgz',
]);

function chatIsMeaningful(filename) {
  if (!filename) return false;
  const base = filename.replace(/\.[^.]+$/, '');
  return !CHAT_HASH_RE.test(base);
}

function chatFileCategory(file) {
  const mt = (file.type || '').toLowerCase();
  if (mt.startsWith('image/')) return 'image';
  if (mt.startsWith('video/')) return 'video';
  if (mt.startsWith('audio/')) return 'audio';
  const ext = '.' + (file.name || '').split('.').pop().toLowerCase();
  if (['.mp4', '.mov', '.avi', '.webm'].includes(ext)) return 'video';
  if (['.mp3', '.wav', '.m4a', '.flac'].includes(ext)) return 'audio';
  if (['.zip', '.rar', '.gz', '.tar', '.tgz'].includes(ext)) return 'archive';
  return 'doc';
}

function chatFileOk(file) {
  const mt = (file.type || '').toLowerCase();
  if (mt.startsWith('image/') || mt.startsWith('video/') || mt.startsWith('audio/')) return true;
  const ext = '.' + (file.name || '').split('.').pop().toLowerCase();
  return CHAT_UPLOAD_EXTS.has(ext);
}

// counters is a mutable object { image, video, audio, doc, archive } tracking
// how many of each category have been inserted so far (base + this batch).
function chatFileSnippet(file, url, counters) {
  const cat = chatFileCategory(file);
  counters[cat] = (counters[cat] || 0) + 1;
  const n = counters[cat];
  const mt = (file.type || '').toLowerCase();

  let label;
  if (chatIsMeaningful(file.name)) {
    label = (file.name || 'file').replace(/[\[\]]/g, '');
  } else {
    label = t('upload.fallback.' + cat) + n;
  }

  if (mt.startsWith('image/') || cat === 'image') return '![' + label + '](' + url + ')';
  if (cat === 'video') return '[🎬 ' + label + '](' + url + ')';
  if (cat === 'audio') return '[🎵 ' + label + '](' + url + ')';
  if (cat === 'archive') return '[📦 ' + label + '](' + url + ')';
  return '[📄 ' + label + '](' + url + ')';
}

// ---- Shared chat input mixin ----
// Used by both TaskModal and ChatWorkspace so the message
// input, file upload, and send/stop logic stays in one place.
// Expects the consuming component to define:
//   data: activeAttemptId, ref: eventStream, ref: messageInput, ref: imgPicker
const chatInputMixin = {
  data() {
    return {
      input: '',
      uploadingImages: false,
      chatDragOver: false,
    };
  },
  computed: {
    chatUploadAccept() { return CHAT_UPLOAD_ACCEPT; },
  },
  methods: {
    onInputKeydown(e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this.sendMsg();
      }
    },
    async sendMsg() {
      if (!this.input.trim() || !this.activeAttemptId) return;
      const text = this.input;
      this.input = '';
      this.$nextTick(() => this.autoGrowInput());
      if (this.$refs.eventStream) this.$refs.eventStream.scrollBottom();
      try { await api('/api/attempts/' + this.activeAttemptId + '/messages', { method: 'POST', body: { text } }); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    // Called when EventStream emits undo-user-message: puts the undone
    // user text back into the input box so the user can edit + resend.
    onUndoUserMessage(text) {
      this.input = text || '';
      this.$nextTick(() => {
        if (this.$refs.messageInput) {
          this.$refs.messageInput.focus();
        }
        this.autoGrowInput();
      });
    },
    pickChatImages() {
      const picker = this.$refs.imgPicker;
      if (!picker) return;
      picker.value = '';
      picker.click();
    },
    async onChatImagePick(e) {
      const files = Array.from(e.target.files || []).filter(chatFileOk);
      if (files.length === 0) return;
      this.uploadingImages = true;
      try {
        const existing = this.input || '';
        const counters = {
          image:   ((existing.match(/!\[/g))   || []).length,
          video:   ((existing.match(/\[🎬/g))  || []).length,
          audio:   ((existing.match(/\[🎵/g))  || []).length,
          doc:     ((existing.match(/\[📄/g))  || []).length,
          archive: ((existing.match(/\[📦/g))  || []).length,
        };
        const insertedLines = [];
        for (const f of files) {
          const fd = new FormData();
          fd.append('file', f);
          const res = await api('/api/uploads', { method: 'POST', body: fd });
          if (!res || !res.url) throw new Error('upload returned no url');
          insertedLines.push(chatFileSnippet(f, res.url, counters));
        }
        const block = insertedLines.join('\n');
        this.input = existing.trim() ? (block + '\n\n' + existing) : (block + '\n\n');
        this.$nextTick(() => {
          this.autoGrowInput();
          const ta = this.$refs.messageInput;
          if (ta) {
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
          }
        });
      } catch (err) {
        toast(t('toast.error', { err: err.message || String(err) }), 'error');
      } finally {
        this.uploadingImages = false;
      }
    },
    async onChatDrop(e) {
      this.chatDragOver = false;
      if (!this.$root.imageUploadEnabled) return;
      const files = Array.from(e.dataTransfer.files || []).filter(chatFileOk);
      if (files.length === 0) return;
      this.uploadingImages = true;
      try {
        const existing = this.input || '';
        const counters = {
          image:   ((existing.match(/!\[/g))   || []).length,
          video:   ((existing.match(/\[🎬/g))  || []).length,
          audio:   ((existing.match(/\[🎵/g))  || []).length,
          doc:     ((existing.match(/\[📄/g))  || []).length,
          archive: ((existing.match(/\[📦/g))  || []).length,
        };
        const insertedLines = [];
        for (const f of files) {
          const fd = new FormData();
          fd.append('file', f);
          const res = await api('/api/uploads', { method: 'POST', body: fd });
          if (!res || !res.url) throw new Error('upload returned no url');
          insertedLines.push(chatFileSnippet(f, res.url, counters));
        }
        const block = insertedLines.join('\n');
        this.input = existing.trim() ? (block + '\n\n' + existing) : (block + '\n\n');
        this.$nextTick(() => {
          this.autoGrowInput();
          const ta = this.$refs.messageInput;
          if (ta) {
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
          }
        });
      } catch (err) {
        toast(t('toast.error', { err: err.message || String(err) }), 'error');
      } finally {
        this.uploadingImages = false;
      }
    },
    autoGrowInput() {
      const el = this.$refs.messageInput;
      if (!el) return;
      el.style.height = 'auto';
      const max = 150;
      el.style.height = Math.min(el.scrollHeight, max) + 'px';
    },
    async cancelAttempt() {
      if (!this.activeAttemptId) return;
      this.confirmStop = false;
      try { await api('/api/attempts/' + this.activeAttemptId + '/cancel', { method: 'POST' }); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
  },
};

const TaskModal = {
  mixins: [chatInputMixin],
  components: { DescriptionEditor, EventStream, TagInput, DependencyPicker, SchedulePicker },
  props: ['taskId'],
  emits: ['close', 'refresh'],
  data() {
    return {
      task: null,
      editing: false,
      form: {
        title: '', description: '', priority: 3, trigger_mode: 'auto',
        preferred_server: '',
        tags: [], dependencies: [],
      },
      attempts: [],
      activeAttemptId: null,
      listOpen: false,          // attempt list collapse state
      confirmNewAttempt: false, // confirmation modal guard
      confirmCopy: false,
      confirmDelete: false,
      confirmDeleteAttemptId: null, // id of attempt showing its confirm state
      confirmStop: false,       // inline 2-click confirm for Stop
      showAttemptHelp: false,
      // Independent loading flags so the task body + attempts render
      // as their respective requests land, instead of blocking the
      // whole modal on whichever is slowest.
      loadingTask: false,
      loadingAttempts: false,
      loadingMoreAttempts: false,
      attemptsHasMore: false,
      // Monotonic counter used to ignore stale responses when the
      // user clicks another card before the in-flight load() finishes.
      _loadSeq: 0,
      // Auto-fullscreen on phones (< 768px) so the card modal fills the
      // viewport by default — on a phone the small-window mode has nothing
      // useful to show behind it and just wastes space. Desktop keeps the
      // windowed default so multiple cards can be cross-referenced.
      fullscreen: false,
      atModalBottom: true,   // hides the jump-to-bottom icon when true
      // Tracks which activeAttemptId we've already asked the server to
      // reconnect to Hermes for. Reset whenever the selection changes so
      // picking a different attempt gets its own catch-up attempt.
      reconnectAskedFor: null,
      // Header dropdown: snap-to-section menu next to Edit. False
      // when closed; toggled by the small chevron, dismissed by
      // any outside click (see _onJumpDocClick handler below).
      jumpOpen: false,
      moveMenuOpen: false,
    };
  },
  watch: {
    confirmStop(v) {
      // Auto-reset the "Confirm stop?" state after a short window so users
      // who change their mind don't hit it accidentally on a later click.
      if (v) setTimeout(() => { this.confirmStop = false; }, 4000);
    },
    taskId: { immediate: true, handler: 'load' },
  },
  // Subscribe to the board's attempt.state_changed events so the
  // open card reflects state flips live — without this the
  // EventStream's continue-pill (which keys off attempts[].state)
  // would only appear after a manual reload.
  mounted() {
    this._unsubBoard = sseSubscribe('/api/stream/board', (evt) => {
      if (!evt || evt.event !== 'attempt.state_changed') return;
      const aid = evt.attempt_id;
      const newState = evt.state;
      if (!aid || !newState) return;
      const idx = this.attempts.findIndex((a) => a.id === aid);
      if (idx >= 0 && this.attempts[idx].state !== newState) {
        this.attempts[idx].state = newState;
      }
    });
    // Click-outside dismissal for the header jump-to-section menu and move menu.
    this._onDocClick = (e) => {
      if (this.jumpOpen) {
        const root = this.$refs.jumpMenu;
        if (root && !root.contains(e.target)) this.jumpOpen = false;
      }
      if (this.moveMenuOpen) {
        const mm = this.$refs.moveMenu;
        if (mm && !mm.contains(e.target)) this.moveMenuOpen = false;
      }
    };
    document.addEventListener('click', this._onDocClick);
  },
  beforeUnmount() {
    if (this._unsubBoard) { this._unsubBoard(); this._unsubBoard = null; }
    if (this._onDocClick) document.removeEventListener('click', this._onDocClick);
  },
  computed: {
    profileForSelected() {
      const id = this.form.preferred_server;
      const s = this.$root.state.servers.find((x) => x.id === id);
      if (!s) return '';
      return s.model || s.profile || 'hermes-agent';
    },
    isArchive() { return this.task && this.task.status === 'archive'; },
    moveTargets() {
      if (!this.task) return [];
      return VALID_TRANSITIONS[this.task.status] || [];
    },
    canStartFirst() {
      // Gate for the ▶ 立即执行 button on a task with zero attempts.
      // Mirrors the always-available "+ new attempt" button that shows
      // when attempts > 0: if zero attempts is a runnable state for a
      // fresh task, it's equally runnable after the user deletes the
      // last attempt, regardless of which column the card now sits in
      // (auto-trigger tasks in particular end up in Done after their
      // run completes; deleting the attempt there used to strand the
      // card with no way to retry).
      return !!this.task;
    },
    currentAttempt() {
      return this.attempts.find((a) => a.id === this.activeAttemptId) || null;
    },
    renderedDescription() {
      return markdown(this.task && this.task.description || '');
    },
    depCandidates() {
      const tasks = this.$root.state.tasks || [];
      // Exclude self to prevent self-dependency in the dropdown.
      return this.taskId ? tasks.filter((t) => t.id !== this.taskId) : tasks;
    },
  },
  template: `
    <div class="modal-overlay" :class="{ fullscreen: fullscreen }">
      <div class="modal" :class="{ fullscreen: fullscreen }">
        <div class="sheet-drag-handle"></div>
        <div class="modal-header">
          <h2>{{ task ? task.title : '…' }}</h2>
          <div class="modal-header-actions">

            <button v-if="task && !editing" class="modal-edit-btn" @click="editing = true">
              <span class="modal-edit-icon">✎</span>
              <span class="modal-edit-label">{{ $t('action.edit') }}</span>
            </button>
            <button v-if="task && !editing" class="ghost copy-task-btn"
                    :title="$t('action.copy_task')"
                    aria-label="Copy task"
                    @click="confirmCopy = true">
              <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
                <rect x="7" y="7" width="10" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/>
                <path d="M5 13H4a1.5 1.5 0 01-1.5-1.5v-9A1.5 1.5 0 014 1h9A1.5 1.5 0 0114.5 2.5V4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
              </svg>
            </button>
            <!-- Jump-to-section menu. Long task cards bury the
                 sections users care about behind a scroll; this
                 lets them snap straight to description / schedule
                 / attempts list / chat-input bottom from the
                 header. Built on the click-outside dismissal idiom
                 (ref-based) rather than <details> so we can also
                 close after a menu item is clicked. -->
            <div v-if="task && !editing" ref="jumpMenu" class="jump-menu" :class="{ open: jumpOpen }">
              <button class="ghost jump-toggle"
                      :title="$t('jump.menu_title')"
                      aria-label="Jump to section"
                      @click.stop="jumpOpen = !jumpOpen">
                <svg viewBox="0 0 12 8" width="12" height="8" aria-hidden="true">
                  <path d="M1 1 L6 6 L11 1" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
              <div v-if="jumpOpen" class="jump-menu-popover">
                <button @click="jumpTo('task')">{{ $t('jump.task') }}</button>
                <button @click="jumpTo('schedule')">{{ $t('jump.schedule') }}</button>
                <button @click="jumpTo('attempts')">{{ $t('jump.attempts') }}</button>
                <button @click="jumpTo('log')">{{ $t('jump.log') }}</button>
                <div v-if="moveTargets.length" class="jump-menu-divider"></div>
                <div v-if="moveTargets.length" class="jump-menu-section-label">{{ $t('action.move_to') }}</div>
                <button v-for="s in moveTargets" :key="s" @click="moveTaskFromJump(s)" class="move-menu-item">
                  ⇄ {{ $t('col.' + s) }}
                </button>
              </div>
            </div>
            <button class="ghost fullscreen-toggle" :class="{ active: fullscreen }"
                    :title="$t(fullscreen ? 'action.exit_fullscreen' : 'action.fullscreen')"
                    aria-label="Toggle fullscreen"
                    @click="fullscreen = !fullscreen">
              <svg v-if="!fullscreen" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                      d="M4 8V4h4M16 8V4h-4M4 12v4h4M16 12v4h-4"/>
              </svg>
              <svg v-else viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                      d="M8 4v4H4M12 4v4h4M8 16v-4H4M12 16v-4h4"/>
              </svg>
            </button>
            <button class="ghost close-btn" @click="$emit('close')">✕</button>
          </div>
        </div>
        <!-- "Jump to bottom" floating icon. Long conversations bury the
             chat input under a scroll; this lets the user skip straight
             to it from anywhere in the modal. Auto-hides once the
             modal-body is already at its bottom. -->
        <button v-if="task" class="modal-scroll-bottom-btn"
                :class="{ hidden: atModalBottom }"
                :title="$t('action.scroll_to_bottom')"
                @click="scrollModalBottom"
                aria-label="Jump to bottom">
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
                  d="M5 8l5 5 5-5"/>
          </svg>
        </button>
        <!-- Placeholder while task body is still in flight. Shows
             the moment the modal opens so users see immediate feedback
             rather than a blank frame. -->
        <div class="modal-body modal-loading" v-if="!task && loadingTask">
          <div class="muted small" style="padding: 40px 0; text-align: center;">{{ $t('modal.loading_task') }}</div>
        </div>
        <div class="modal-body" ref="modalBody" v-if="task" @scroll="onModalBodyScroll">
          <!-- Edit form -->
          <div v-if="editing">
            <div class="form-row">
              <label>{{ $t('field.title') }} <span class="required">*</span></label>
              <input type="text" v-model="form.title">
            </div>
            <div class="form-row">
              <label>{{ $t('field.description') }} <span class="optional">({{ $t('field.optional') }})</span></label>
              <description-editor v-model="form.description" :rows="10" :image-upload-enabled="$root.imageUploadEnabled"></description-editor>
            </div>
            <div class="form-inline">
              <div class="form-row" style="flex:1">
                <label>{{ $t('field.priority') }} <span class="optional">({{ $t('field.optional') }})</span></label>
                <select v-model.number="form.priority">
                  <option v-for="p in [1,2,3,4,5]" :key="p" :value="p">P{{ p }}</option>
                </select>
              </div>
              <div class="form-row" style="flex:1">
                <label>{{ $t('field.trigger') }} <span class="optional">({{ $t('field.optional') }})</span></label>
                <select v-model="form.trigger_mode">
                  <option value="auto">{{ $t('field.trigger.auto') }}</option>
                  <option value="manual">{{ $t('field.trigger.manual') }}</option>
                </select>
              </div>
            </div>
            <div class="form-row">
              <label>{{ $t('field.server') }} <span class="optional">({{ $t('field.optional') }})</span></label>
              <select v-model="form.preferred_server">
                <option value="">{{ $t('field.auto_load_balance') }}</option>
                <option v-for="s in $root.state.servers" :key="s.id" :value="s.id">
                  {{ s.name || s.id }} · {{ s.model || s.profile || 'hermes-agent' }}
                </option>
              </select>
            </div>
            <div class="form-row">
              <label>{{ $t('field.tags') }} <span class="optional">({{ $t('field.optional') }})</span></label>
              <tag-input v-model="form.tags" :placeholder="$t('placeholder.tags')"></tag-input>
            </div>
            <div class="form-row">
              <label>{{ $t('field.dependencies') }} <span class="optional">({{ $t('field.optional') }})</span></label>
              <dependency-picker v-model="form.dependencies" :candidates="depCandidates"></dependency-picker>
            </div>
            <div class="edit-actions">
              <button @click="editing = false">{{ $t('action.cancel') }}</button>
              <button class="primary" @click="save">{{ $t('action.save') }}</button>
            </div>
          </div>

          <!-- Read view -->
          <div v-else>
            <dl class="task-meta-grid">
              <div>
                <dt>{{ $t('field.priority') }}</dt>
                <dd><span class="priority-badge" :class="'p' + task.priority">P{{ task.priority }}</span></dd>
              </div>
              <div>
                <dt>{{ $t('field.trigger') }}</dt>
                <dd>{{ $t('field.trigger.' + task.trigger_mode) }}</dd>
              </div>
              <div>
                <dt>{{ $t('field.server') }}</dt>
                <dd>{{ serverDisplay(task.preferred_server) }}</dd>
              </div>
              <div v-if="task.tags && task.tags.length" class="task-meta-wide">
                <dt>{{ $t('field.tags_short') }}</dt>
                <dd class="task-meta-tags"><span v-for="tag in task.tags" :key="tag" class="tag-chip">{{ tag }}</span></dd>
              </div>
              <div v-if="task.dependencies && task.dependencies.length">
                <dt>{{ $t('field.dependencies') }}</dt>
                <dd>⛓ {{ task.dependencies.length }}</dd>
              </div>
              <div>
                <dt>{{ $t('field.created') }}</dt>
                <dd>{{ formatTime(task.created_at) }}</dd>
              </div>
            </dl>

            <div v-if="task.description" ref="descSection" class="task-desc" v-html="renderedDescription"></div>
            <p v-else ref="descSection" class="task-desc-empty">{{ $t('task.no_description') }}</p>

            <!-- Schedule feature is infrequently used. Keep it collapsed
                 behind a small heading so it doesn't dominate the modal. -->
            <details ref="scheduleSection" class="schedule-details">
              <summary>⏱ {{ $t('schedule.heading') }}</summary>
              <schedule-picker :task-id="taskId"></schedule-picker>
            </details>

            <h3 ref="attemptsSection" class="attempts-heading">
              {{ $t('attempt.heading') }}
              <button class="help-btn" type="button" :title="$t('attempt.help_title')" @click="showAttemptHelp = !showAttemptHelp">?</button>
              <span class="attempts-count">{{ attempts.length }}</span>
              <button v-if="attempts.length > 0"
                      class="ghost small attempt-toggle" @click="listOpen = !listOpen">
                {{ listOpen ? $t('attempt.collapse') : $t('attempt.expand') }}
              </button>
              <!-- When there are zero attempts the old "Start" button lived
                   inside the attempt list, which is collapsed by default.
                   Surfacing the action on the heading row makes sure manual-
                   trigger tasks are actually startable without the user
                   having to discover the list toggle first. -->
              <button v-if="canStartFirst && attempts.length === 0"
                      class="primary small start-now-btn"
                      @click="confirmNewAttempt = true">
                ▶ {{ $t('action.start_now') }}
              </button>
            </h3>
            <div v-if="showAttemptHelp" class="help-popover">
              {{ $t('attempt.help') }}
            </div>

            <div class="attempt-panel" :class="{ stacked: !listOpen }">
              <div class="attempt-list" v-show="listOpen">
                <div v-if="loadingAttempts && attempts.length === 0" class="muted small" style="padding: 8px 0;">
                  {{ $t('attempt.loading') }}
                </div>
                <button v-if="attemptsHasMore && attempts.length > 0"
                        class="ghost small attempt-load-earlier"
                        :disabled="loadingMoreAttempts"
                        @click="loadMoreAttempts">
                  {{ loadingMoreAttempts ? $t('attempt.loading') : $t('attempt.load_earlier') }}
                </button>
                <div v-for="a in attempts" :key="a.id" class="attempt-item"
                     :class="{active: a.id === activeAttemptId}"
                     @click="activeAttemptId = a.id">
                  <div class="state" :class="a.state">{{ $t('attempt.state.' + a.state) }}</div>
                  <div class="meta">{{ serverDisplay(a.server_id) }}</div>
                  <div class="time">{{ formatTime(a.started_at) }}</div>
                  <div class="shortid">{{ a.id.slice(0,8) }}</div>
                  <button v-if="canDeleteAttempt(a) && confirmDeleteAttemptId !== a.id"
                          class="danger small attempt-del-btn"
                          :title="$t('action.delete_attempt')"
                          @click.stop="confirmDeleteAttemptId = a.id">✕</button>
                  <button v-else-if="canDeleteAttempt(a)"
                          class="danger small attempt-del-btn"
                          :title="$t('action.confirm_delete')"
                          @click.stop="deleteAttempt(a.id)">{{ $t('action.confirm_delete') }}</button>
                </div>
                <button v-if="attempts.length > 0" class="secondary small new-attempt-btn"
                        @click="confirmNewAttempt = true">
                  + {{ $t('action.new_attempt') }}
                </button>
              </div>
              <div class="attempt-content">
                <event-stream ref="eventStream" :attempt-id="activeAttemptId" :attempt-state="currentAttempt && currentAttempt.state"
                              @undo-user-message="onUndoUserMessage"></event-stream>
                <div v-if="activeAttemptId" class="input-area"
                     :class="{'chat-drag-over': chatDragOver}"
                     @dragover.prevent="chatDragOver = true"
                     @dragleave.prevent="chatDragOver = false"
                     @drop.prevent="onChatDrop">
                  <div class="input-bar">
                    <textarea ref="messageInput"
                              class="message-input"
                              v-model="input"
                              rows="1"
                              enterkeyhint="enter"
                              :placeholder="$t('placeholder.send_message')"
                              @keydown="onInputKeydown"
                              @input="autoGrowInput"></textarea>
                    <!-- Image upload — only surfaced when OSS is wired up;
                         without a public URL Hermes can't actually fetch
                         what the user pastes (the LLM provider can't reach
                         localhost). Reuses the same /api/uploads endpoint
                         that DescriptionEditor uses. -->
                    <button v-if="$root.imageUploadEnabled"
                            type="button"
                            class="ghost img-upload-btn"
                            :disabled="uploadingImages"
                            :title="$t('attempt.upload_file_title')"
                            aria-label="Upload file"
                            @click="pickChatImages">
                      <span v-if="!uploadingImages">📎</span>
                      <span v-else>⏳</span>
                    </button>
                    <input v-if="$root.imageUploadEnabled"
                           type="file" :accept="chatUploadAccept" multiple
                           ref="imgPicker" style="display:none"
                           @change="onChatImagePick">
                    <button class="primary" @click="sendMsg">{{ $t('action.send') }}</button>
                    <button v-if="!confirmStop" class="danger" @click="confirmStop = true">
                      {{ $t('action.stop') }}
                    </button>
                    <button v-else class="danger" @click="cancelAttempt">
                      {{ $t('action.confirm_stop') }}
                    </button>
                  </div>
                  <div class="input-hint">{{ $t('attempt.send_hint') }}</div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Footer -->
        <div class="modal-footer" v-if="task && !editing">
          <!-- Delete only visible when task sits in Archive (#6) -->
          <button v-if="isArchive && !confirmDelete" class="danger" @click="confirmDelete = true">
            {{ $t('action.delete') }}
          </button>
          <button v-if="isArchive && confirmDelete" class="danger" @click="del">
            {{ $t('action.confirm_delete') }}
          </button>
        </div>

        <!-- Copy task confirmation -->
        <div v-if="confirmCopy" class="modal-overlay inner" @click.self="confirmCopy = false">
          <div class="modal confirm">
            <div class="modal-body">
              <p><strong>{{ $t('confirm.copy_task.title') }}</strong></p>
              <p class="muted">{{ $t('confirm.copy_task.body') }}</p>
            </div>
            <div class="modal-footer">
              <button @click="confirmCopy = false">{{ $t('action.cancel') }}</button>
              <button class="primary" @click="copyTask">{{ $t('action.confirm') }}</button>
            </div>
          </div>
        </div>

        <!-- New attempt confirmation (#3) -->
        <div v-if="confirmNewAttempt" class="modal-overlay inner" @click.self="confirmNewAttempt = false">
          <div class="modal confirm">
            <div class="modal-body">
              <p><strong>{{ $t('confirm.new_attempt.title') }}</strong></p>
              <p class="muted">{{ $t('confirm.new_attempt.body') }}</p>
            </div>
            <div class="modal-footer">
              <button @click="confirmNewAttempt = false">{{ $t('action.cancel') }}</button>
              <button class="primary" @click="actuallyStartAttempt">{{ $t('action.confirm') }}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
  methods: {
    formatTime(ts) {
      if (!ts) return '';
      try {
        const d = new Date(ts);
        return new Intl.DateTimeFormat(currentLang.value, { dateStyle: 'short', timeStyle: 'medium' }).format(d);
      } catch { return ts; }
    },
    serverDisplay(id) {
      if (!id) return t('field.auto_load_balance');
      const sv = (this.$root.state.servers || []).find((s) => s.id === id);
      return sv ? (sv.name || sv.id) : id;
    },
    // load fires the task-detail and attempt-list fetches in parallel
    // so the modal body can render the moment the task row lands,
    // without waiting on the attempts response. A monotonic seq
    // guards against stale responses when the user clicks another
    // card mid-flight.
    load() {
      if (!this.taskId) { this.task = null; return; }
      const seq = ++this._loadSeq;
      const taskId = this.taskId;

      this.loadingTask = true;
      this.loadingAttempts = true;
      this.attempts = [];
      this.attemptsHasMore = false;

      // (1) task detail
      api('/api/tasks/' + taskId)
        .then((r) => {
          if (seq !== this._loadSeq) return; // user switched cards
          this.task = r.task;
          const deps = (r.task.dependencies || []).map((d) => (typeof d === 'string'
            ? { task_id: d, required_state: 'done' }
            : { task_id: d.task_id, required_state: d.required_state || 'done' }));
          this.form = {
            title: r.task.title,
            description: r.task.description || '',
            priority: r.task.priority,
            trigger_mode: r.task.trigger_mode,
            preferred_server: r.task.preferred_server || '',
            tags: [...(r.task.tags || [])],
            dependencies: deps,
          };
        })
        .catch((e) => {
          if (seq === this._loadSeq) toast(t('toast.error', { err: e.message }), 'error');
        })
        .finally(() => {
          if (seq === this._loadSeq) this.loadingTask = false;
        });

      // (2) attempt list — most recent 50, with "load earlier" paging
      //     handled by loadMoreAttempts below.
      api('/api/tasks/' + taskId + '/attempts?limit=50')
        .then((ar) => {
          if (seq !== this._loadSeq) return;
          this.attempts = (ar.attempts || []).sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')));
          this.attemptsHasMore = !!ar.has_more;
          if (!this.activeAttemptId || !this.attempts.some((a) => a.id === this.activeAttemptId)) {
            this.activeAttemptId = this.attempts.length ? this.attempts[this.attempts.length - 1].id : null;
          }
          this.listOpen = this.attempts.length > 1;
          this.$nextTick(() => {
            this.onModalBodyScroll();
            setTimeout(() => this.onModalBodyScroll(), 300);
          });
        })
        .catch((e) => {
          if (seq === this._loadSeq) toast(t('toast.error', { err: e.message }), 'error');
        })
        .finally(() => {
          if (seq === this._loadSeq) this.loadingAttempts = false;
        });
    },

    async loadMoreAttempts() {
      if (this.loadingMoreAttempts || !this.attemptsHasMore || this.attempts.length === 0) return;
      this.loadingMoreAttempts = true;
      try {
        const oldest = this.attempts[0];
        const before = new Date(oldest.started_at).getTime();
        const ar = await api('/api/tasks/' + this.taskId + '/attempts?limit=50&before=' + before);
        const older = (ar.attempts || []).sort((a, b) =>
          String(a.started_at || '').localeCompare(String(b.started_at || '')));
        this.attempts = older.concat(this.attempts);
        this.attemptsHasMore = !!ar.has_more;
      } catch (e) {
        toast(t('toast.error', { err: e.message }), 'error');
      } finally {
        this.loadingMoreAttempts = false;
      }
    },
    async save() {
      try {
        const payload = {
          title: this.form.title,
          description: this.form.description,
          priority: this.form.priority,
          trigger_mode: this.form.trigger_mode,
          preferred_server: this.form.preferred_server,
          tags: this.form.tags,
          dependencies: this.form.dependencies.filter((d) => d.task_id),
        };
        await api('/api/tasks/' + this.taskId, { method: 'PATCH', body: payload });
        this.editing = false;
        await this.load();
        this.$emit('refresh');
        toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async moveTaskFromJump(toStatus) {
      this.jumpOpen = false;
      return this.moveTask(toStatus);
    },
    async moveTask(toStatus) {
      this.moveMenuOpen = false;
      try {
        await api('/api/tasks/' + this.taskId + '/transition', { method: 'POST', body: { to: toStatus, reason: 'move_menu' } });
        await this.load();
        this.$emit('refresh');
        await refreshTasks();
      } catch (e) {
        if (e.body && e.body.code === 'concurrency_limit') {
          toast(t('toast.concurrency_limit', { level: e.body.level }), 'warning');
        } else {
          toast(t('toast.error', { err: e.message }), 'error');
        }
      }
    },
    async del() {
      try {
        await api('/api/tasks/' + this.taskId, { method: 'DELETE' });
        toast(t('toast.deleted'));
        this.$emit('close');
        this.$emit('refresh');
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    canDeleteAttempt(a) {
      // Running / needs_input attempts must be stopped before they can be
      // removed — otherwise we'd be orphaning a live Hermes stream.
      return a && a.state !== 'queued' && a.state !== 'running' && a.state !== 'needs_input';
    },
    async deleteAttempt(id) {
      // Optimistic update: pull the attempt out of the local list
      // immediately so the DOM updates on the same frame. If the
      // server rejects (e.g. concurrent Stop-then-Delete race), we
      // roll back and re-load from the server to reconcile.
      this.confirmDeleteAttemptId = null;
      const prev = this.attempts;
      this.attempts = this.attempts.filter((a) => a.id !== id);
      if (this.activeAttemptId === id) {
        this.activeAttemptId = this.attempts.length
          ? this.attempts[this.attempts.length - 1].id
          : null;
      }
      try {
        await api('/api/attempts/' + id, { method: 'DELETE' });
        this.$emit('refresh');
        toast(t('toast.deleted'));
      } catch (e) {
        this.attempts = prev;
        await this.load();
        toast(t('toast.error', { err: e.message }), 'error');
      }
    },
    async actuallyStartAttempt() {
      this.confirmNewAttempt = false;
      try {
        const r = await api('/api/tasks/' + this.taskId + '/attempts', {
          method: 'POST',
          body: { server_id: this.form.preferred_server || '' },
        });
        if (r.attempt) this.activeAttemptId = r.attempt.id;
        await this.load();
        this.$emit('refresh');
      } catch (e) {
        if (e.body && e.body.code === 'concurrency_limit') {
          toast(t('toast.concurrency_limit', { level: e.body.level }), 'warning');
        } else {
          toast(t('toast.error', { err: e.message }), 'error');
        }
      }
    },
    async copyTask() {
      this.confirmCopy = false;
      try {
        const now = new Date();
        const ts = now.getFullYear() + '-' +
          String(now.getMonth() + 1).padStart(2, '0') + '-' +
          String(now.getDate()).padStart(2, '0') + ' ' +
          String(now.getHours()).padStart(2, '0') + ':' +
          String(now.getMinutes()).padStart(2, '0');
        const payload = {
          title: this.task.title + ' [' + ts + ']',
          description: this.task.description || '',
          priority: this.task.priority,
          trigger_mode: this.task.trigger_mode,
          preferred_server: this.task.preferred_server || '',
          tags: [...(this.task.tags || [])],
          status: 'draft',
        };
        await api('/api/tasks', { method: 'POST', body: payload });
        this.$emit('refresh');
        toast(t('toast.task_copied'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    scrollModalBottom() {
      const body = this.$refs.modalBody;
      if (!body) return;
      try { body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' }); }
      catch { body.scrollTop = body.scrollHeight; }
    },
    // Header dropdown action: snap the modal-body scroll position to
    // a named section. For "attempts" we also force the list open
    // because the heading alone isn't useful if it's collapsed.
    // For "log" we reuse scrollModalBottom — the chat input area is
    // always at the bottom so jumping there exposes the live log
    // tail and the input box at once.
    jumpTo(target) {
      this.jumpOpen = false;
      const body = this.$refs.modalBody;
      if (!body) return;
      const smoothTo = (el) => {
        if (!el) return;
        // scrollIntoView's options mode anchors the element top to
        // the modal-body's top, taking the header height into
        // account via scrollMargin if we ever set it.
        try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        catch { el.scrollTop = 0; }
      };
      if (target === 'task')     { smoothTo(this.$refs.descSection); return; }
      if (target === 'schedule') {
        const el = this.$refs.scheduleSection;
        if (el && !el.open) el.open = true;
        this.$nextTick(() => smoothTo(el));
        return;
      }
      if (target === 'attempts') {
        if (!this.listOpen) this.listOpen = true;
        this.$nextTick(() => smoothTo(this.$refs.attemptsSection));
        return;
      }
      if (target === 'log') { this.scrollModalBottom(); return; }
    },
    onModalBodyScroll() {
      // Hide the jump-to-bottom icon once the user is within 60 px of the
      // actual bottom. Small tolerance avoids the icon flickering on and
      // off during a smooth-scroll animation.
      const body = this.$refs.modalBody;
      if (!body) return;
      const atBottom = (body.scrollHeight - body.scrollTop - body.clientHeight) < 60;
      this.atModalBottom = atBottom;
      // When the user scrolls far enough to see the send / input area we
      // treat that as "I want the latest" — ask the backend to reopen the
      // Hermes run stream for this attempt. Idempotent: already-live
      // streams short-circuit server-side as "already_live", and we throttle
      // to at most one request per selected attempt.
      if (atBottom && this.activeAttemptId &&
          this.reconnectAskedFor !== this.activeAttemptId) {
        this.reconnectAskedFor = this.activeAttemptId;
        this.tryReconnectAttempt(this.activeAttemptId);
      }
    },
    async tryReconnectAttempt(attemptID) {
      try {
        await api('/api/attempts/' + attemptID + '/reconnect', { method: 'POST' });
      } catch { /* best-effort; any error is visible in event log */ }
    },
  },
};

// ---------------- Settings modal ----------------

const SettingsModal = {
  emits: ['close'],
  data() {
    return {
      tab: 'servers',
      editServer: null,
      newPw: '', oldPw: '',
      oss: {}, ossNewSecret: '',
      tags: [], tagEdit: null,
      userForm: { username: '', password: '', is_admin: false },
    };
  },
  computed: {
    servers() { return this.$root.state.servers; },
    preferences() { return this.$root.state.preferences; },
    settings() { return this.$root.state.settings; },
    auth() { return this.$root.state.auth; },
    me() { return this.$root.state.auth.user || {}; },
    isAdmin() { return !!this.me.is_admin; },
    users() { return this.$root.state.users || []; },
  },
  mounted() {
    this.oss = Object.assign({
      enabled: false, endpoint: '', bucket: '', access_key_id: '',
      path_prefix: '', public_base: '',
    }, this.settings.oss || {});
    this.reloadTags();
  },
  template: `
    <div class="modal-overlay" @click.self="$emit('close')">
      <div class="modal" style="max-width:960px">
        <div class="sheet-drag-handle"></div>
        <div class="modal-header">
          <h2>{{ $t('action.settings') }}</h2>
          <div class="modal-header-actions">
            <button v-if="isAdmin" @click="reloadConfig">{{ $t('action.reload_config') }}</button>
            <button class="ghost" @click="$emit('close')">✕</button>
          </div>
        </div>
        <div class="modal-body">
          <div class="settings-grid">
            <div class="settings-nav">
              <button :class="{active: tab==='servers'}" @click="tab='servers'">{{ $t('settings.nav.servers') }}</button>
              <button v-if="isAdmin" :class="{active: tab==='global'}" @click="tab='global'">{{ $t('settings.nav.global') }}</button>
              <button :class="{active: tab==='access'}" @click="tab='access'">{{ $t('settings.nav.access') }}</button>
              <button v-if="isAdmin" :class="{active: tab==='users'}" @click="tab='users'">{{ $t('settings.nav.users') }}</button>
              <button :class="{active: tab==='preferences'}" @click="tab='preferences'">{{ $t('settings.nav.preferences') }}</button>
              <button v-if="isAdmin" :class="{active: tab==='integrations'}" @click="tab='integrations'">{{ $t('settings.nav.integrations') }}</button>
              <button :class="{active: tab==='tags'}" @click="tab='tags'">{{ $t('settings.nav.tags') }}</button>
              <button v-if="isAdmin" :class="{active: tab==='archive'}" @click="tab='archive'">{{ $t('settings.nav.archive') }}</button>
            </div>
            <div class="settings-content">
              <!-- Servers -->
              <div v-if="tab==='servers'" class="settings-section">
                <h3>{{ $t('settings.nav.servers') }}</h3>
                <p class="helper">{{ $t('settings.servers_helper') }}</p>
                <table class="tbl">
                  <thead><tr>
                    <th>ID</th><th>{{ $t('th.name') }}</th><th>{{ $t('th.base_url') }}</th>
                    <th>{{ $t('th.model') }}</th><th>{{ $t('th.load_balance_weight') }}</th><th>{{ $t('th.default') }}</th>
                    <th>{{ $t('th.shared') }}</th><th></th>
                  </tr></thead>
                  <tbody>
                    <tr v-for="s in servers" :key="s.id">
                      <td>{{ s.id }}</td>
                      <td>{{ s.name }}</td>
                      <td><code>{{ s.base_url }}</code></td>
                      <td>{{ s.model || s.profile || 'hermes-agent' }}</td>
                      <td>{{ s.load_balance_weight || 1 }}</td>
                      <td>{{ s.is_default ? '✓' : '' }}</td>
                      <td>{{ s.shared ? '✓' : '' }}<span v-if="!s.mine" class="muted"> ({{ $t('field.shared_by_other') }})</span></td>
                      <td>
                        <button v-if="s.mine" @click="editServerInit(s)">{{ $t('action.edit') }}</button>
                        <button @click="testServer(s.id)">{{ $t('action.test_connection') }}</button>
                        <button v-if="s.mine" class="danger" @click="delServer(s.id)">✕</button>
                      </td>
                    </tr>
                  </tbody>
                </table>
                <button class="primary" @click="editServerInit(null)" style="margin-top:10px">+ {{ $t('action.new_server') }}</button>

                <div v-if="editServer" class="server-edit">
                  <h4>{{ editServer.__edit ? $t('action.edit_server') : $t('action.new_server') }}</h4>
                  <div class="form-row"><label>ID</label><input type="text" v-model="editServer.id" :disabled="editServer.__edit"></div>
                  <div class="form-row"><label>{{ $t('th.name') }}</label><input type="text" v-model="editServer.name"></div>
                  <div class="form-row"><label>{{ $t('th.base_url') }}</label><input type="text" v-model="editServer.base_url"></div>
                  <div class="form-row">
                    <label>API Key (Hermes <code>API_SERVER_KEY</code>)
                      <span v-if="editServer.__edit && editServer.has_api_key" class="api-key-set">· {{ $t('field.api_key_already_set') }}</span>
                    </label>
                    <input type="password" v-model="editServer.api_key" :placeholder="$t('field.api_key_placeholder')">
                  </div>
                  <div class="form-row">
                    <label>{{ $t('settings.model_label') }}</label>
                    <input type="text" v-model="editServer.model" :placeholder="$t('settings.model_placeholder')">
                    <div class="desc-hint">{{ $t('settings.model_hint') }}</div>
                  </div>
                  <div class="form-inline">
                    <div class="form-row" style="flex:1"><label>{{ $t('settings.max_concurrent_server') }}</label><input type="number" min="1" v-model.number="editServer.max_concurrent"></div>
                    <div class="form-row" style="flex:1"><label>{{ $t('settings.load_balance_weight') }}</label><input type="number" min="1" v-model.number="editServer.load_balance_weight"><div class="desc-hint">{{ $t('settings.load_balance_weight_hint') }}</div></div>
                  </div>
                  <div v-if="isAdmin" class="form-row"><label><input type="checkbox" v-model="editServer.is_default"> {{ $t('settings.default_server') }}</label></div>
                  <div class="form-row"><label><input type="checkbox" v-model="editServer.shared"> {{ $t('field.shared_label') }}</label>
                    <div class="desc-hint">{{ $t('field.shared_hint_server') }}</div>
                  </div>

                  <details class="setup-guide" open style="margin-top:16px">
                    <summary><strong>🛠 {{ $t('setup_guide.title') }}</strong></summary>
                    <p class="helper">{{ $t('setup_guide.intro') }}</p>
                    <h5>{{ $t('setup_guide.section_a') }}</h5>
                    <ol>
                      <li>{{ $t('setup_guide.step_a1') }} <code>openssl rand -hex 20</code></li>
                      <li>{{ $t('setup_guide.step_a2') }} <code>~/.hermes/.env</code>{{ $t('setup_guide.step_a2_suffix') }}
<pre>API_SERVER_ENABLED=true
API_SERVER_KEY={{ $t('setup_guide.step_a2_keyhint') }}
API_SERVER_HOST=0.0.0.0
API_SERVER_PORT=8642</pre>
                      </li>
                      <li>{{ $t('setup_guide.step_a3_prefix') }} <code>hermes gateway restart</code> ({{ $t('setup_guide.step_a3_or') }} <code>hermes gateway start</code> {{ $t('setup_guide.step_a3_suffix') }})</li>
                      <li>{{ $t('setup_guide.step_a4_prefix') }} <code>curl -H "Authorization: Bearer &lt;key&gt;" http://127.0.0.1:8642/health</code> → <code>{"status":"ok"}</code></li>
                      <li>{{ $t('setup_guide.step_a5_prefix') }} <strong>Base URL</strong> = <code>http://&lt;hermes-host&gt;:8642</code> {{ $t('setup_guide.step_a5_and') }} <strong>API Key</strong> = {{ $t('setup_guide.step_a5_suffix') }}</li>
                    </ol>
                    <h5>{{ $t('setup_guide.section_b') }}</h5>
                    <div class="copy-block">
                      <button class="copy-btn" @click="copyHermesPrompt">📋 {{ $t('setup_guide.copy_prompt') }}</button>
                      <pre>{{ hermesSetupPrompt() }}</pre>
                    </div>
                    <p class="helper" style="margin-top:8px">
                      <strong>{{ $t('setup_guide.tip_label') }}</strong>{{ $t('setup_guide.tip_body') }}
                    </p>
                  </details>

                  <div class="edit-actions">
                    <button @click="editServer = null">{{ $t('action.cancel') }}</button>
                    <button class="primary" @click="saveServer">{{ $t('action.save') }}</button>
                  </div>
                </div>
              </div>

              <!-- Global -->
              <div v-if="tab==='global'" class="settings-section">
                <h3>{{ $t('settings.nav.global') }}</h3>
                <div class="form-row"><label>{{ $t('settings.scan_interval') }}</label><input type="number" v-model.number="settings.scheduler.scan_interval_seconds"></div>
                <div class="form-row"><label>{{ $t('settings.global_max') }}</label><input type="number" v-model.number="settings.scheduler.global_max_concurrent"></div>
                <div class="form-row"><label>{{ $t('settings.listen_addr') }}</label><input type="text" v-model="settings.server.listen"></div>
                <button class="primary" @click="saveSettings">{{ $t('action.save') }}</button>
              </div>

              <!-- Access: change password (every user) -->
              <div v-if="tab==='access'" class="settings-section">
                <h3>{{ $t('settings.nav.access') }}</h3>
                <p class="helper">{{ $t('settings.change_password_intro', { u: me.username }) }}</p>
                <div class="form-row"><label>{{ $t('field.old_password') }}</label><input type="password" v-model="oldPw"></div>
                <div class="form-row"><label>{{ $t('field.new_password') }}</label><input type="password" v-model="newPw"></div>
                <button class="primary" @click="changePw">{{ $t('action.change_password') }}</button>
              </div>

              <!-- Users (admin only) -->
              <div v-if="tab==='users' && isAdmin" class="settings-section">
                <h3>{{ $t('settings.nav.users') }}</h3>
                <p class="helper">{{ $t('settings.users_helper') }}</p>
                <table class="tbl">
                  <thead><tr>
                    <th>{{ $t('field.username') }}</th>
                    <th>{{ $t('field.role') }}</th>
                    <th>{{ $t('field.status') }}</th>
                    <th></th>
                  </tr></thead>
                  <tbody>
                    <tr v-for="u in users" :key="u.username">
                      <td>{{ u.username }}</td>
                      <td>{{ u.is_admin ? $t('field.role_admin') : $t('field.role_user') }}</td>
                      <td>{{ u.disabled ? $t('field.status_disabled') : $t('field.status_active') }}</td>
                      <td>
                        <button @click="resetUserPw(u)">{{ $t('action.reset_password') }}</button>
                        <button v-if="u.username !== me.username" @click="toggleUserDisabled(u)">
                          {{ u.disabled ? $t('action.enable_user') : $t('action.disable_user') }}
                        </button>
                        <button v-if="u.username !== me.username" class="danger" @click="deleteUser(u)">✕</button>
                      </td>
                    </tr>
                    <tr v-if="!users.length"><td colspan="4" class="empty">{{ $t('settings.users_empty') }}</td></tr>
                  </tbody>
                </table>
                <h4>{{ $t('action.new_user') }}</h4>
                <div class="form-row"><label>{{ $t('field.username') }}</label><input type="text" v-model="userForm.username"></div>
                <div class="form-row"><label>{{ $t('field.password') }}</label><input type="password" v-model="userForm.password"></div>
                <div class="form-row"><label><input type="checkbox" v-model="userForm.is_admin"> {{ $t('field.is_admin') }}</label></div>
                <button class="primary" @click="createUser">{{ $t('action.create_user') }}</button>
              </div>

              <!-- Preferences -->
              <div v-if="tab==='preferences'" class="settings-section">
                <h3>{{ $t('settings.nav.preferences') }}</h3>
                <div class="form-row">
                  <label>{{ $t('settings.language') }}</label>
                  <select v-model="preferences.language">
                    <option value="">{{ $t('settings.language_auto') }}</option>
                    <option value="en">English</option>
                    <option value="zh-CN">简体中文</option>
                  </select>
                </div>
                <div class="form-row">
                  <label>{{ $t('settings.theme') }}</label>
                  <select v-model="preferences.theme">
                    <option value="dark">{{ $t('settings.theme_dark') }}</option>
                    <option value="light">{{ $t('settings.theme_light') }}</option>
                  </select>
                </div>
                <div class="form-row"><label><input type="checkbox" v-model="preferences.sound.enabled"> {{ $t('settings.sound_enabled') }}</label></div>
                <div class="form-row">
                  <label>{{ $t('settings.sound_volume') }}: {{ Math.round((preferences.sound.volume||0)*100) }}%</label>
                  <input type="range" min="0" max="1" step="0.05" v-model.number="preferences.sound.volume">
                </div>
                <div class="form-row sound-row">
                  <label><input type="checkbox" v-model="preferences.sound.events.execute_start"> {{ $t('settings.sound_execute_start') }}</label>
                  <button type="button" class="secondary small preview-btn" @click="previewSound('execute_start')">▶ {{ $t('settings.sound_preview') }}</button>
                </div>
                <div class="form-row sound-row">
                  <label><input type="checkbox" v-model="preferences.sound.events.needs_input"> {{ $t('settings.sound_needs_input') }}</label>
                  <button type="button" class="secondary small preview-btn" @click="previewSound('needs_input')">▶ {{ $t('settings.sound_preview') }}</button>
                </div>
                <div class="form-row sound-row">
                  <label><input type="checkbox" v-model="preferences.sound.events.done"> {{ $t('settings.sound_done') }}</label>
                  <button type="button" class="secondary small preview-btn" @click="previewSound('done')">▶ {{ $t('settings.sound_preview') }}</button>
                </div>
                <button class="primary" @click="savePrefs">{{ $t('action.save') }}</button>
              </div>

              <!-- Integrations (Aliyun OSS) -->
              <div v-if="tab==='integrations'" class="settings-section">
                <h3>{{ $t('settings.nav.integrations') }}</h3>
                <p class="helper">{{ $t('settings.oss_helper') }}</p>
                <div class="form-row"><label><input type="checkbox" v-model="oss.enabled"> {{ $t('settings.oss_enable') }}</label></div>
                <div class="form-row"><label>Endpoint</label><input type="text" v-model="oss.endpoint" placeholder="oss-cn-hangzhou.aliyuncs.com"></div>
                <div class="form-row"><label>Bucket</label><input type="text" v-model="oss.bucket"></div>
                <div class="form-row"><label>AccessKey ID</label><input type="text" v-model="oss.access_key_id"></div>
                <div class="form-row"><label>AccessKey Secret</label>
                  <input type="password" v-model="ossNewSecret" :placeholder="settings.oss_has_secret ? $t('settings.oss_keep_secret') : ''">
                </div>
                <div class="form-row"><label>{{ $t('settings.oss_prefix') }}</label><input type="text" v-model="oss.path_prefix" placeholder="hermes-taskboard/"></div>
                <div class="form-row"><label>{{ $t('settings.oss_public_base') }}</label><input type="text" v-model="oss.public_base" placeholder="https://cdn.example.com/"></div>
                <button class="primary" @click="saveOSS">{{ $t('action.save') }}</button>
              </div>

              <!-- Tags -->
              <div v-if="tab==='tags'" class="settings-section">
                <h3>{{ $t('settings.nav.tags') }}</h3>
                <p class="helper">{{ $t('settings.tags_helper') }}</p>
                <table class="tbl">
                  <thead><tr>
                    <th>{{ $t('th.name') }}</th>
                    <th>{{ $t('tag.system_prompt_col') }}</th>
                    <th>{{ $t('th.shared') }}</th>
                    <th></th>
                  </tr></thead>
                  <tbody>
                    <tr v-for="t in tags" :key="t.name">
                      <td><span class="tag-chip">{{ t.name }}</span></td>
                      <td class="sys-prompt-cell">
                        <span v-if="t.system_prompt" class="sys-prompt-preview">{{ t.system_prompt }}</span>
                        <span v-else class="muted">—</span>
                      </td>
                      <td>{{ t.shared ? '✓' : '' }}<span v-if="!tagIsMine(t)" class="muted"> ({{ $t('field.shared_by_other') }})</span></td>
                      <td class="tag-actions">
                        <button v-if="tagIsMine(t)" @click="tagEditInit(t)">{{ $t('action.edit') }}</button>
                        <button v-if="tagIsMine(t)" class="danger small" @click="delTag(t.name)">✕</button>
                      </td>
                    </tr>
                    <tr v-if="!tags.length"><td colspan="4" class="empty">{{ $t('settings.tags_empty') }}</td></tr>
                  </tbody>
                </table>
                <button class="primary" @click="tagEditInit(null)" style="margin-top:10px">+ {{ $t('action.new_tag') }}</button>

                <div v-if="tagEdit" class="server-edit">
                  <h4>{{ tagEdit.__edit ? $t('action.edit_tag') : $t('action.new_tag') }}</h4>
                  <div class="form-row">
                    <label>{{ $t('th.name') }} <span class="required">*</span></label>
                    <input type="text" v-model="tagEdit.name" placeholder="backend">
                  </div>
                  <div class="form-row">
                    <label>
                      {{ $t('tag.system_prompt_col') }}
                      <span class="optional">({{ $t('field.optional') }})</span>
                    </label>
                    <textarea v-model="tagEdit.system_prompt" rows="6"
                              :placeholder="$t('tag.system_prompt_placeholder')"></textarea>
                    <div class="desc-hint">{{ $t('tag.system_prompt_hint') }}</div>
                  </div>
                  <div class="form-row">
                    <label><input type="checkbox" v-model="tagEdit.shared"> {{ $t('field.shared_label') }}</label>
                    <div class="desc-hint">{{ $t('field.shared_hint_tag') }}</div>
                  </div>
                  <div class="edit-actions">
                    <button @click="tagEdit = null">{{ $t('action.cancel') }}</button>
                    <button class="primary" @click="saveTag">{{ $t('action.save') }}</button>
                  </div>
                </div>
              </div>

              <!-- Archive -->
              <div v-if="tab==='archive'" class="settings-section">
                <h3>{{ $t('settings.nav.archive') }}</h3>
                <div class="form-row"><label>{{ $t('settings.archive_days') }}</label><input type="number" v-model.number="settings.archive.auto_purge_days"></div>
                <button class="primary" @click="saveSettings">{{ $t('action.save') }}</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
  methods: {
    async reloadTags() {
      try { const r = await api('/api/tags'); this.tags = r.tags || []; }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    tagEditInit(tag) {
      // __origName lets the server spot a rename (new name ≠ old name)
      // so the stale on-disk file gets removed + a public uniqueness
      // check runs against the new name. Blank for "new tag".
      if (tag) this.tagEdit = { ...tag, __edit: true, __origName: tag.name };
      else this.tagEdit = { name: '', system_prompt: '', shared: false, __origName: '' };
    },
    tagIsMine(tag) {
      // Backend now flags ownership explicitly: viewer's own tags come
      // through with mine=true, shared tags from other users come
      // through with mine=false. Admins are no longer a cross-user
      // bypass — to touch another user's tag, log in as them.
      return !!(tag && tag.mine);
    },
    async saveTag() {
      if (!this.tagEdit.name.trim()) { toast(t('tag.name_required'), 'error'); return; }
      try {
        await api('/api/tags', { method: 'POST', body: {
          name: this.tagEdit.name.trim(),
          system_prompt: this.tagEdit.system_prompt || '',
          shared: !!this.tagEdit.shared,
          old_name: this.tagEdit.__origName || '',
        }});
        this.tagEdit = null;
        await this.reloadTags();
        toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async delTag(name) {
      if (!confirm(t('confirm.delete_tag', { name }))) return;
      try { await api('/api/tags/' + encodeURIComponent(name), { method: 'DELETE' }); await this.reloadTags(); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    previewSound(kind) {
      // Apply the current draft volume + blanket-enable so previews work even
      // when the specific event's checkbox is off; restore the real prefs
      // right after. This is local-only — nothing is persisted here.
      const draft = this.preferences.sound || { enabled: true, volume: 0.7, events: {} };
      setSoundPrefs({
        enabled: true,
        volume: draft.volume,
        events: { execute_start: true, needs_input: true, done: true },
      });
      playSound(kind);
      // Restore real prefs after the short tone finishes (~0.3 s).
      setTimeout(() => setSoundPrefs(draft), 500);
    },
    hermesSetupPrompt() {
      return `Help me enable Hermes's API server so taskboard can reach this host.

1. Generate a random API key: run \`openssl rand -hex 20\` and remember the output.
2. Open ~/.hermes/.env and add (or update) these four lines:
     API_SERVER_ENABLED=true
     API_SERVER_KEY=<the key from step 1>
     API_SERVER_HOST=0.0.0.0
     API_SERVER_PORT=8642
3. Restart Hermes: \`hermes gateway restart\` (or \`hermes gateway start\` if it wasn't running).
4. Verify: \`curl -s -H "Authorization: Bearer <key>" http://127.0.0.1:8642/health\` should print \`{"status":"ok","platform":"hermes-agent"}\`.
5. Report back: (a) the base URL other hosts can reach (e.g. http://<this-host-ip>:8642), and (b) the API key you generated. I'll paste them into taskboard.`;
    },
    async copyHermesPrompt() {
      try {
        await navigator.clipboard.writeText(this.hermesSetupPrompt());
        toast('Prompt copied — paste into a Hermes chat.');
      } catch (e) {
        toast('Copy failed: ' + e.message, 'error');
      }
    },
    editServerInit(s) {
      if (s) {
        this.editServer = {
          ...s,
          api_key: '',
          model: s.model || s.profile || 'hermes-agent',
          load_balance_weight: s.load_balance_weight || 1,
          __edit: true,
        };
      } else {
        this.editServer = {
          id: '', name: '', base_url: 'http://127.0.0.1:8642',
          api_key: '', is_default: false, max_concurrent: 10,
          model: 'hermes-agent', load_balance_weight: 1,
          shared: false,
        };
      }
    },
    async saveServer() {
      const s = this.editServer;
      try {
        const payload = {
          id: s.id, name: s.name, base_url: s.base_url,
          api_key: s.api_key || '', is_default: !!s.is_default,
          max_concurrent: s.max_concurrent || 10,
          model: (s.model || '').trim(),
          load_balance_weight: Math.max(1, Number(s.load_balance_weight) || 1),
          shared: !!s.shared,
        };
        if (s.__edit) await api('/api/servers/' + s.id, { method: 'PATCH', body: payload });
        else await api('/api/servers', { method: 'POST', body: payload });
        this.editServer = null;
        await refreshServers();
        toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async delServer(id) {
      if (!confirm(t('confirm.delete_server', { id }))) return;
      try { await api('/api/servers/' + id, { method: 'DELETE' }); await refreshServers(); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async testServer(id) {
      try {
        const r = await api('/api/servers/' + id + '/test', { method: 'POST' });
        toast(r.ok ? t('toast.ok') : t('toast.error', { err: r.error || '' }), r.ok ? 'info' : 'error');
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async saveSettings() {
      try { await api('/api/settings', { method: 'PUT', body: this.settings }); toast(t('toast.saved')); await refreshSettings(); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async savePrefs() {
      try {
        await api('/api/preferences', { method: 'PUT', body: this.preferences });
        if (this.preferences.sound) setSoundPrefs(this.preferences.sound);
        if (this.preferences.language) await setLanguage(this.preferences.language);
        applyTheme(this.preferences.theme || 'dark');
        toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async saveOSS() {
      const payload = { oss: { ...this.oss, access_key_secret: this.ossNewSecret || '' } };
      try {
        await api('/api/settings', { method: 'PUT', body: payload });
        this.ossNewSecret = '';
        await refreshSettings();
        this.oss = Object.assign({}, this.settings.oss || {});
        toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async reloadConfig() {
      try { await api('/api/config/reload', { method: 'POST' }); await refreshAll(); toast(t('toast.saved')); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async changePw() {
      try {
        await api('/api/auth/change', { method: 'POST', body: { old_password: this.oldPw, new_password: this.newPw } });
        this.oldPw = ''; this.newPw = ''; toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async createUser() {
      if (!this.userForm.username.trim() || this.userForm.password.length < 8) {
        toast(t('toast.user_form_invalid'), 'error'); return;
      }
      try {
        await api('/api/users', { method: 'POST', body: {
          username: this.userForm.username.trim(),
          password: this.userForm.password,
          is_admin: !!this.userForm.is_admin,
        }});
        this.userForm = { username: '', password: '', is_admin: false };
        await refreshUsers();
        toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async resetUserPw(u) {
      const pw = prompt(t('prompt.new_password_for', { u: u.username }));
      if (!pw) return;
      try { await api('/api/users/' + encodeURIComponent(u.username) + '/password', { method: 'POST', body: { password: pw } }); toast(t('toast.saved')); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async toggleUserDisabled(u) {
      try {
        await api('/api/users/' + encodeURIComponent(u.username) + '/disabled', { method: 'PATCH', body: { disabled: !u.disabled } });
        await refreshUsers();
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async deleteUser(u) {
      if (!confirm(t('confirm.delete_user', { u: u.username }))) return;
      try { await api('/api/users/' + encodeURIComponent(u.username), { method: 'DELETE' }); await refreshUsers(); }
      catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
  },
};

const Login = {
  data() { return { u: '', p: '', err: '' }; },
  template: `
    <div class="login-shell">
      <div class="login-card">
        <h1>{{ $t('login.title') }}</h1>
        <div class="form-row"><label>{{ $t('field.username') }}</label><input type="text" v-model="u" autofocus></div>
        <div class="form-row"><label>{{ $t('field.password') }}</label><input type="password" v-model="p" @keyup.enter="submit"></div>
        <p v-if="err" class="error-line">{{ err }}</p>
        <button class="primary" style="width:100%" @click="submit">{{ $t('login.submit') }}</button>
        <p class="hint">{{ $t('login.first_time_hint') }}</p>
      </div>
    </div>
  `,
  methods: {
    async submit() {
      try {
        await api('/api/auth/login', { method: 'POST', body: { username: this.u, password: this.p } });
        location.href = '/';
      } catch (e) { this.err = t('toast.bad_login'); }
    },
  },
};

// ---- Chat mode components ----

const ChatSidebarPanel = {
  props: ['status', 'tasks', 'selectedTaskId'],
  emits: ['select-task'],
  inject: ['chatDrag'],
  data() { return { expanded: this.status === 'execute' }; },
  computed: {
    statusIcon() {
      return ({ draft: '✎', plan: '☷', execute: '▶', verify: '✓', done: '★', archive: '☐' })[this.status] || '•';
    },
  },
  watch: {
    // Auto-expand when the selected task is in this panel.
    selectedTaskId(id) {
      if (id && this.tasks.some((t) => t.id === id)) this.expanded = true;
    },
  },
  template: `
    <div class="sidebar-panel" :data-status="status">
      <div class="sidebar-panel-header" @click="expanded = !expanded">
        <span class="sidebar-panel-icon">{{ statusIcon }}</span>
        <span class="sidebar-panel-title">{{ $t('col.' + status) }}</span>
        <span class="sidebar-panel-count">{{ tasks.length }}</span>
        <span class="sidebar-chevron">{{ expanded ? '▼' : '▶' }}</span>
      </div>
      <div v-show="expanded" class="sidebar-panel-list">
        <div v-for="task in tasks" :key="task.id"
             class="sidebar-task-item"
             :data-task-id="task.id"
             :class="{ active: task.id === selectedTaskId, running: task.active_attempts > 0, 'needs-input': !task.active_attempts && task.needs_input_attempts > 0 }"
             @pointerdown="e => onItemPointerDown(e, task)"
             @click="e => onItemClick(e, task)">
          <span class="sidebar-task-name">{{ task.title }}</span>
          <span class="priority-badge tiny" :class="'p' + task.priority">P{{ task.priority }}</span>
          <span v-if="task.active_attempts" class="attempt-badge running tiny">▶</span>
        </div>
        <div v-if="!tasks.length" class="sidebar-empty">{{ $t('chat.no_tasks') }}</div>
      </div>
    </div>
  `,
  methods: {
    onItemPointerDown(e, task) {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, textarea, select, a')) return;
      this._dragStarted = false;
      this._downX = e.clientX; this._downY = e.clientY;
      const el = e.currentTarget;
      const threshold = 5;
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      };
      const onMove = (ev) => {
        if (Math.abs(ev.clientX - this._downX) <= threshold && Math.abs(ev.clientY - this._downY) <= threshold) return;
        cleanup();
        this._dragStarted = true;
        this.chatDrag.start(e, task.id, el);
      };
      const onUp = () => cleanup();
      const onCancel = () => cleanup();
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    onItemClick(e, task) {
      if (this._dragStarted) { this._dragStarted = false; return; }
      if (e.target.closest('button, input, textarea')) return;
      this.$emit('select-task', task.id);
    },
  },
};

const ChatSidebar = {
  components: { ChatSidebarPanel },
  props: ['selectedTaskId', 'drawerOpen'],
  emits: ['toggle-drawer', 'select-task'],
  computed: {
    grouped() {
      const out = {};
      for (const c of COLUMNS) out[c] = [];
      for (const task of this.$root.state.tasks) {
        (out[task.status] || (out[task.status] = [])).push(task);
      }
      return out;
    },
  },
  template: `
    <aside class="chat-sidebar" :class="{ open: drawerOpen }">
      <div class="sidebar-header">
        <span class="sidebar-header-title">{{ $t('sidebar.tasks') }}</span>
        <button class="ghost sidebar-close-btn" @click="$emit('toggle-drawer')" :title="$t('action.close')">✕</button>
      </div>
      <div class="sidebar-panels">
        <chat-sidebar-panel v-for="c in ['draft','plan','execute','verify','done','archive']"
                            :key="c" :status="c" :tasks="grouped[c] || []"
                            :selected-task-id="selectedTaskId"
                            @select-task="id => $emit('select-task', id)" />
      </div>
      <div class="sidebar-footer">
        <button class="primary small" style="width:100%" @click="$root.state.showNewTask = true">+ {{ $t('action.new_task') }}</button>
      </div>
    </aside>
  `,
};

const ChatWorkspace = {
  components: { EventStream, TagInput, DependencyPicker, DescriptionEditor, SchedulePicker },
  mixins: [chatInputMixin],
  props: ['taskId'],
  emits: ['close-task'],
  data() {
    return {
      task: null,
      editing: false,
      form: {
        title: '', description: '', priority: 3, trigger_mode: 'auto',
        preferred_server: '', tags: [], dependencies: [],
      },
      attempts: [],
      activeAttemptId: null,
      headerExpanded: false,
      listOpen: false,
      confirmNewAttempt: false,
      confirmDelete: false,
      confirmDeleteAttemptId: null,
      confirmStop: false,
      showAttemptHelp: false,
      loadingTask: false,
      loadingAttempts: false,
      loadingMoreAttempts: false,
      attemptsHasMore: false,
      _loadSeq: 0,
      reconnectAskedFor: null,
      moveMenuOpen: false,
    };
  },
  watch: {
    confirmStop(v) { if (v) setTimeout(() => { this.confirmStop = false; }, 4000); },
    taskId: { immediate: true, handler: 'load' },
  },
  mounted() {
    this._unsubBoard = sseSubscribe('/api/stream/board', (evt) => {
      if (!evt || evt.event !== 'attempt.state_changed') return;
      const aid = evt.attempt_id;
      const newState = evt.state;
      if (!aid || !newState) return;
      const idx = this.attempts.findIndex((a) => a.id === aid);
      if (idx >= 0 && this.attempts[idx].state !== newState) {
        this.attempts[idx].state = newState;
      }
    });
    // Click-outside dismissal for the move menu.
    this._onDocClick = (e) => {
      if (this.moveMenuOpen) {
        const mm = this.$refs.moveMenu;
        if (mm && !mm.contains(e.target)) this.moveMenuOpen = false;
      }
    };
    document.addEventListener('click', this._onDocClick);
  },
  beforeUnmount() {
    if (this._unsubBoard) { this._unsubBoard(); this._unsubBoard = null; }
    if (this._onDocClick) document.removeEventListener('click', this._onDocClick);
  },
  computed: {
    currentAttempt() {
      return this.attempts.find((a) => a.id === this.activeAttemptId) || null;
    },
    renderedDescription() {
      return markdown(this.task && this.task.description || '');
    },
    depCandidates() {
      const tasks = this.$root.state.tasks || [];
      return this.taskId ? tasks.filter((t) => t.id !== this.taskId) : tasks;
    },
    canStartFirst() { return !!this.task; },
    isArchive() { return this.task && this.task.status === 'archive'; },
    moveTargets() {
      if (!this.task) return [];
      return VALID_TRANSITIONS[this.task.status] || [];
    },
  },
  template: `
    <div class="chat-workspace">
      <template v-if="task">
        <!-- Collapsible task header -->
        <div class="chat-task-header">
          <div class="chat-task-summary" @click="headerExpanded = !headerExpanded">
            <span class="status-badge" :class="task.status">{{ $t('col.' + task.status) }}</span>
            <span class="chat-task-title">{{ task.title }}</span>
            <span class="priority-badge" :class="'p' + task.priority">P{{ task.priority }}</span>
            <span v-if="task.active_attempts" class="attempt-badge running">▶ {{ task.active_attempts }}</span>
            <div ref="moveMenu" class="jump-menu chat-chevron-menu" :class="{ open: moveMenuOpen }">
              <button class="ghost jump-toggle chat-chevron-btn" @click.stop="moveMenuOpen = !moveMenuOpen">
                <span>{{ moveMenuOpen ? '▲' : '▼' }}</span>
              </button>
              <div v-if="moveMenuOpen" class="jump-menu-popover">
                <div v-if="moveTargets.length" class="jump-menu-section-label">{{ $t('action.move_to') }}</div>
                <button v-for="s in moveTargets" :key="s" @click.stop="moveTask(s)" class="move-menu-item">
                  ⇄ {{ $t('col.' + s) }}
                </button>
              </div>
            </div>
            <button class="ghost small" @click.stop="$emit('close-task')" :title="$t('action.close')">✕</button>
          </div>
          <div v-if="headerExpanded" class="chat-task-details">
            <!-- Edit form -->
            <div v-if="editing" class="chat-detail-section">
              <div class="form-row"><label>{{ $t('field.title') }} <span class="required">*</span></label><input type="text" v-model="form.title"></div>
              <div class="form-row"><label>{{ $t('field.description') }}</label><description-editor v-model="form.description" :rows="4" :image-upload-enabled="$root.imageUploadEnabled"></description-editor></div>
              <div class="form-inline">
                <div class="form-row" style="flex:1"><label>{{ $t('field.priority') }}</label><select v-model.number="form.priority"><option v-for="p in [1,2,3,4,5]" :key="p" :value="p">P{{ p }}</option></select></div>
                <div class="form-row" style="flex:1"><label>{{ $t('field.trigger') }}</label><select v-model="form.trigger_mode"><option value="auto">{{ $t('field.trigger.auto') }}</option><option value="manual">{{ $t('field.trigger.manual') }}</option></select></div>
              </div>
              <div class="form-row"><label>{{ $t('field.server') }}</label><select v-model="form.preferred_server"><option value="">{{ $t('field.auto_load_balance') }}</option><option v-for="s in $root.state.servers" :key="s.id" :value="s.id">{{ s.name || s.id }} · {{ s.model || s.profile || 'hermes-agent' }}</option></select></div>
              <div class="form-row"><label>{{ $t('field.tags') }}</label><tag-input v-model="form.tags" :placeholder="$t('placeholder.tags')"></tag-input></div>
              <div class="form-row"><label>{{ $t('field.dependencies') }}</label><dependency-picker v-model="form.dependencies" :candidates="depCandidates"></dependency-picker></div>
              <div class="edit-actions">
                <button @click="editing = false">{{ $t('action.cancel') }}</button>
                <button class="primary" @click="save">{{ $t('action.save') }}</button>
              </div>
            </div>
            <!-- Read view -->
            <div v-else class="chat-detail-section">
              <div class="chat-detail-actions">
                <button class="small" @click="editing = true">✎ {{ $t('action.edit') }}</button>
                <button v-if="isArchive && !confirmDelete" class="danger small" @click="confirmDelete = true">{{ $t('action.delete') }}</button>
                <button v-if="isArchive && confirmDelete" class="danger small" @click="del">{{ $t('action.confirm_delete') }}</button>
              </div>
              <dl class="task-meta-grid compact">
                <div><dt>{{ $t('field.trigger') }}</dt><dd>{{ $t('field.trigger.' + task.trigger_mode) }}</dd></div>
                <div><dt>{{ $t('field.server') }}</dt><dd>{{ serverDisplay(task.preferred_server) }}</dd></div>
                <div v-if="task.tags && task.tags.length" class="task-meta-wide"><dt>{{ $t('field.tags_short') }}</dt><dd class="task-meta-tags"><span v-for="tag in task.tags" :key="tag" class="tag-chip">{{ tag }}</span></dd></div>
                <div><dt>{{ $t('field.created') }}</dt><dd>{{ formatTime(task.created_at) }}</dd></div>
              </dl>
              <div v-if="task.description" class="chat-task-desc" v-html="renderedDescription"></div>

              <!-- Attempts -->
              <div class="chat-attempts">
                <div class="chat-attempts-head">
                  <span class="chat-attempts-title">{{ $t('attempt.heading') }} ({{ attempts.length }})</span>
                  <button v-if="attempts.length > 0" class="ghost small" @click="listOpen = !listOpen">{{ listOpen ? $t('attempt.collapse') : $t('attempt.expand') }}</button>
                  <button v-if="canStartFirst && attempts.length === 0" class="primary small" @click="confirmNewAttempt = true">▶ {{ $t('action.start_now') }}</button>
                  <button v-if="attempts.length > 0" class="secondary small" @click="confirmNewAttempt = true">+ {{ $t('action.new_attempt') }}</button>
                </div>
                <div v-if="listOpen" class="chat-attempts-list">
                  <button v-if="attemptsHasMore" class="ghost small attempt-load-earlier" :disabled="loadingMoreAttempts" @click="loadMoreAttempts">{{ loadingMoreAttempts ? $t('attempt.loading') : $t('attempt.load_earlier') }}</button>
                  <div v-for="a in attempts" :key="a.id" class="attempt-item" :class="{active: a.id === activeAttemptId}" @click="activeAttemptId = a.id">
                    <div class="state" :class="a.state">{{ $t('attempt.state.' + a.state) }}</div>
                    <div class="meta">{{ serverDisplay(a.server_id) }}</div>
                    <div class="time">{{ formatTime(a.started_at) }}</div>
                    <button v-if="canDeleteAttempt(a) && confirmDeleteAttemptId !== a.id" class="danger small attempt-del-btn" @click.stop="confirmDeleteAttemptId = a.id">✕</button>
                    <button v-else-if="canDeleteAttempt(a)" class="danger small attempt-del-btn" @click.stop="deleteAttempt(a.id)">{{ $t('action.confirm_delete') }}</button>
                  </div>
                </div>
              </div>

              <!-- Schedule -->
              <details class="schedule-details">
                <summary>⏱ {{ $t('schedule.heading') }}</summary>
                <schedule-picker :task-id="taskId"></schedule-picker>
              </details>
            </div>
          </div>
        </div>

        <!-- Event stream fills the middle -->
        <div class="chat-stream-area">
          <event-stream ref="eventStream" :attempt-id="activeAttemptId" :attempt-state="currentAttempt && currentAttempt.state"
                        @undo-user-message="onUndoUserMessage" />
        </div>

        <!-- Pinned input bar at bottom -->
        <div v-if="activeAttemptId" class="chat-input-area"
             :class="{'chat-drag-over': chatDragOver}"
             @dragover.prevent="chatDragOver = true"
             @dragleave.prevent="chatDragOver = false"
             @drop.prevent="onChatDrop">
          <div class="input-bar">
            <textarea ref="messageInput" class="message-input" v-model="input"
                      rows="1" :placeholder="$t('placeholder.send_message')"
                      enterkeyhint="enter"
                      @keydown="onInputKeydown" @input="autoGrowInput"></textarea>
            <button v-if="$root.imageUploadEnabled" type="button" class="ghost img-upload-btn"
                    :disabled="uploadingImages" :title="$t('attempt.upload_file_title')"
                    aria-label="Upload file" @click="pickChatImages">
              <span v-if="!uploadingImages">📎</span><span v-else>⏳</span>
            </button>
            <input v-if="$root.imageUploadEnabled" type="file" :accept="chatUploadAccept" multiple
                   ref="imgPicker" style="display:none" @change="onChatImagePick">
            <button class="primary" @click="sendMsg">{{ $t('action.send') }}</button>
            <button v-if="!confirmStop" class="danger" @click="confirmStop = true">{{ $t('action.stop') }}</button>
            <button v-else class="danger" @click="cancelAttempt">{{ $t('action.confirm_stop') }}</button>
          </div>
        </div>
      </template>

      <!-- Empty state when no task selected -->
      <div v-else class="chat-empty-state">
        <div class="chat-empty-inner">
          <div class="chat-empty-icon">💬</div>
          <p>{{ $t('chat.select_task') }}</p>
        </div>
      </div>

      <!-- New attempt confirmation -->
      <div v-if="confirmNewAttempt" class="modal-overlay inner" @click.self="confirmNewAttempt = false">
        <div class="modal confirm">
          <div class="modal-body">
            <p><strong>{{ $t('confirm.new_attempt.title') }}</strong></p>
            <p class="muted">{{ $t('confirm.new_attempt.body') }}</p>
          </div>
          <div class="modal-footer">
            <button @click="confirmNewAttempt = false">{{ $t('action.cancel') }}</button>
            <button class="primary" @click="actuallyStartAttempt">{{ $t('action.confirm') }}</button>
          </div>
        </div>
      </div>
    </div>
  `,
  methods: {
    formatTime(ts) {
      if (!ts) return '';
      try { return new Intl.DateTimeFormat(currentLang.value, { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(ts)); }
      catch { return ts; }
    },
    serverDisplay(id) {
      if (!id) return t('field.auto_load_balance');
      const sv = (this.$root.state.servers || []).find((s) => s.id === id);
      return sv ? (sv.name || sv.id) : id;
    },
    load() {
      if (!this.taskId) { this.task = null; return; }
      const seq = ++this._loadSeq;
      this.loadingTask = true;
      this.loadingAttempts = true;
      this.attempts = [];
      this.attemptsHasMore = false;
      this.headerExpanded = false;

      api('/api/tasks/' + this.taskId)
        .then((r) => {
          if (seq !== this._loadSeq) return;
          this.task = r.task;
          const deps = (r.task.dependencies || []).map((d) => (typeof d === 'string'
            ? { task_id: d, required_state: 'done' }
            : { task_id: d.task_id, required_state: d.required_state || 'done' }));
          this.form = {
            title: r.task.title, description: r.task.description || '',
            priority: r.task.priority, trigger_mode: r.task.trigger_mode,
            preferred_server: r.task.preferred_server || '',
            tags: [...(r.task.tags || [])], dependencies: deps,
          };
        })
        .catch((e) => { if (seq === this._loadSeq) toast(t('toast.error', { err: e.message }), 'error'); })
        .finally(() => { if (seq === this._loadSeq) this.loadingTask = false; });

      api('/api/tasks/' + this.taskId + '/attempts?limit=50')
        .then((ar) => {
          if (seq !== this._loadSeq) return;
          this.attempts = (ar.attempts || []).sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')));
          this.attemptsHasMore = !!ar.has_more;
          if (!this.activeAttemptId || !this.attempts.some((a) => a.id === this.activeAttemptId)) {
            this.activeAttemptId = this.attempts.length ? this.attempts[this.attempts.length - 1].id : null;
          }
          this.listOpen = this.attempts.length > 1;
        })
        .catch((e) => { if (seq === this._loadSeq) toast(t('toast.error', { err: e.message }), 'error'); })
        .finally(() => { if (seq === this._loadSeq) this.loadingAttempts = false; });
    },
    async loadMoreAttempts() {
      if (this.loadingMoreAttempts || !this.attemptsHasMore || this.attempts.length === 0) return;
      this.loadingMoreAttempts = true;
      try {
        const oldest = this.attempts[0];
        const before = new Date(oldest.started_at).getTime();
        const ar = await api('/api/tasks/' + this.taskId + '/attempts?limit=50&before=' + before);
        const older = (ar.attempts || []).sort((a, b) => String(a.started_at || '').localeCompare(String(b.started_at || '')));
        this.attempts = older.concat(this.attempts);
        this.attemptsHasMore = !!ar.has_more;
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
      finally { this.loadingMoreAttempts = false; }
    },
    async save() {
      try {
        const payload = {
          title: this.form.title, description: this.form.description,
          priority: this.form.priority, trigger_mode: this.form.trigger_mode,
          preferred_server: this.form.preferred_server, tags: this.form.tags,
          dependencies: this.form.dependencies.filter((d) => d.task_id),
        };
        await api('/api/tasks/' + this.taskId, { method: 'PATCH', body: payload });
        this.editing = false;
        await this.load();
        this.$root.doRefresh();
        toast(t('toast.saved'));
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    async moveTask(toStatus) {
      this.moveMenuOpen = false;
      try {
        await api('/api/tasks/' + this.taskId + '/transition', { method: 'POST', body: { to: toStatus, reason: 'move_menu' } });
        await this.load();
        this.$root.doRefresh();
      } catch (e) {
        if (e.body && e.body.code === 'concurrency_limit') {
          toast(t('toast.concurrency_limit', { level: e.body.level }), 'warning');
        } else {
          toast(t('toast.error', { err: e.message }), 'error');
        }
      }
    },
    async del() {
      try {
        await api('/api/tasks/' + this.taskId, { method: 'DELETE' });
        toast(t('toast.deleted'));
        this.$emit('close-task');
        this.$root.doRefresh();
      } catch (e) { toast(t('toast.error', { err: e.message }), 'error'); }
    },
    canDeleteAttempt(a) {
      return a && a.state !== 'queued' && a.state !== 'running' && a.state !== 'needs_input';
    },
    async deleteAttempt(id) {
      this.confirmDeleteAttemptId = null;
      const prev = this.attempts;
      this.attempts = this.attempts.filter((a) => a.id !== id);
      if (this.activeAttemptId === id) {
        this.activeAttemptId = this.attempts.length ? this.attempts[this.attempts.length - 1].id : null;
      }
      try {
        await api('/api/attempts/' + id, { method: 'DELETE' });
        this.$root.doRefresh();
        toast(t('toast.deleted'));
      } catch (e) {
        this.attempts = prev;
        await this.load();
        toast(t('toast.error', { err: e.message }), 'error');
      }
    },
    async actuallyStartAttempt() {
      this.confirmNewAttempt = false;
      try {
        const r = await api('/api/tasks/' + this.taskId + '/attempts', {
          method: 'POST', body: { server_id: this.form.preferred_server || '' },
        });
        if (r.attempt) this.activeAttemptId = r.attempt.id;
        await this.load();
        this.$root.doRefresh();
      } catch (e) {
        if (e.body && e.body.code === 'concurrency_limit') {
          toast(t('toast.concurrency_limit', { level: e.body.level }), 'warning');
        } else {
          toast(t('toast.error', { err: e.message }), 'error');
        }
      }
    },
  },
};

const ChatView = {
  components: { ChatSidebar, ChatWorkspace },
  data() {
    return {
      selectedTaskId: null,
      drawerOpen: false,
      _isMobile: typeof window !== 'undefined' && window.innerWidth < 768,
    };
  },
  provide() {
    const self = this;
    return {
      chatDrag: createDragController({
        containerSelector: '.sidebar-panel[data-status]',
        itemSelector: '.sidebar-task-item',
        async onDrop({ taskId, toStatus, beforeId, afterId }) {
          if (!toStatus) return;
          try {
            const body = { to: toStatus, reason: 'drag', before_id: beforeId || '', after_id: afterId || '' };
            await api('/api/tasks/' + taskId + '/transition', { method: 'POST', body });
            await refreshTasks();
          } catch (e) {
            if (e.body && e.body.code === 'concurrency_limit') {
              toast(t('toast.concurrency_limit', { level: e.body.level }), 'warning');
            } else {
              toast(t('toast.error', { err: e.message }), 'error');
            }
            await refreshTasks();
          }
        },
      }),
    };
  },
  mounted() {
    this._onResize = () => { this._isMobile = window.innerWidth < 768; };
    window.addEventListener('resize', this._onResize);
  },
  beforeUnmount() {
    if (this._onResize) window.removeEventListener('resize', this._onResize);
  },
  template: `
    <div class="chat-layout">
      <chat-sidebar :selected-task-id="selectedTaskId" :drawer-open="drawerOpen"
                    @toggle-drawer="drawerOpen = !drawerOpen"
                    @select-task="onSelectTask" />
      <chat-workspace :task-id="selectedTaskId"
                      @close-task="selectedTaskId = null" />
      <button v-if="!drawerOpen" class="chat-drawer-toggle" @click="drawerOpen = true" :title="$t('sidebar.tasks')">☰</button>
      <div v-if="drawerOpen" class="chat-drawer-backdrop" @click="drawerOpen = false"></div>
    </div>
  `,
  methods: {
    onSelectTask(id) {
      this.selectedTaskId = id;
      this.drawerOpen = false;
    },
  },
};

// ---------------- Root App ----------------

const drag = createDragController({
  async onDrop({ taskId, toStatus, beforeId, afterId }) {
    if (!toStatus) return;
    try {
      const body = { to: toStatus, reason: 'drag', before_id: beforeId || '', after_id: afterId || '' };
      await api('/api/tasks/' + taskId + '/transition', { method: 'POST', body });
      await refreshTasks();
    } catch (e) {
      if (e.body && e.body.code === 'concurrency_limit') {
        toast(t('toast.concurrency_limit', { level: e.body.level }), 'warning');
      } else {
        toast(t('toast.error', { err: e.message }), 'error');
      }
      await refreshTasks();
    }
  },
});

// HelpModal — fetches /docs/manual.{lang}.md and renders it via the
// existing markdown renderer. Bilingual via currentLang. The pages live
// in internal/webfs/web/docs and are committed alongside top-level
// docs/manual.*.md (which are symlinks to these).
const HelpModal = {
  emits: ['close'],
  data() { return { html: '', loading: true, lang: currentLang.value }; },
  watch: {
    lang(v) { this.load(v); },
  },
  computed: {
    currentLang() { return currentLang.value; },
    sourceUrl() { return '/docs/manual.' + currentLang.value + '.md'; },
  },
  template: `
    <div class="modal-overlay" @click.self="$emit('close')">
      <div class="modal manual">
        <div class="sheet-drag-handle"></div>
        <div class="modal-header">
          <h2>{{ $t('help.title') }}</h2>
          <div class="modal-header-actions">
            <a class="ghost manual-source-link" :href="sourceUrl" target="_blank" rel="noopener"
               :title="$t('help.view_source')">md ↗</a>
            <button class="ghost close-btn" @click="$emit('close')">✕</button>
          </div>
        </div>
        <div class="modal-body">
          <div v-if="loading" class="muted small">{{ $t('help.loading') }}</div>
          <div v-else class="manual-body" v-html="html"></div>
        </div>
      </div>
    </div>
  `,
  methods: {
    async load() {
      this.loading = true;
      try {
        const r = await fetch('/docs/manual.' + currentLang.value + '.md', { cache: 'no-cache' });
        const txt = await r.text();
        this.html = renderMarkdown(txt);
      } catch (e) {
        this.html = '<p class="error-line">' + (e && e.message || 'fetch failed') + '</p>';
      }
      this.loading = false;
    },
  },
  mounted() {
    this.load();
    // Re-render when the user toggles language while the modal is open.
    this._unwatch = Vue.watch(currentLang, () => this.load());
  },
  beforeUnmount() { if (this._unwatch) this._unwatch(); },
};

const App = {
  components: { Column, TaskModal, NewTaskModal, SettingsModal, Login, HelpModal, ChatView },
  provide: { drag },
  data() { return { state, search: '', columns: COLUMNS, menuOpen: false }; },
  computed: {
    isLogin() { return state.route === '/login'; },
    imageUploadEnabled() {
      const s = state.settings || {};
      if (typeof s.upload_enabled === 'boolean') {
        return s.upload_enabled;
      }
      const oss = s.oss || {};
      return !!(oss.enabled && s.oss_has_secret);
    },
    grouped() {
      const out = {};
      for (const c of COLUMNS) out[c] = [];
      const q = this.search.trim().toLowerCase();
      for (const task of state.tasks) {
        if (q && !task.title.toLowerCase().includes(q) && !(task.description_excerpt || '').toLowerCase().includes(q)) continue;
        (out[task.status] || (out[task.status] = [])).push(task);
      }
      // The backend returns rows in (status, position ASC) order, so just keep
      // the array order. Don't re-sort here — that's issue #8.
      return out;
    },
    isMobile() { return window.innerWidth < 768; },
    themeIsLight() { return state.preferences.theme === 'light'; },
    langLabel() { return currentLang.value === 'zh-CN' ? '中' : 'EN'; },
    appVersion() { return APP_VERSION; },
    currentUser() { return state.auth.user; },
  },
  template: `
    <div v-if="isLogin"><login></login></div>
    <div v-else>
      <div class="topbar">
        <h1><span class="logo">⧉</span><span class="topbar-title">{{ $t('app.title') }}</span></h1>
        <div class="spacer"></div>
        <input type="search" v-model="search" :placeholder="$t('placeholder.search')" class="topbar-search">
        <span v-if="currentUser" class="topbar-user" :title="currentUser.is_admin ? $t('field.role_admin') : $t('field.role_user')">
          {{ currentUser.username }}<span v-if="currentUser.is_admin" class="topbar-admin-badge">★</span>
        </span>
        <div class="topbar-menu-wrapper">
          <button class="icon topbar-menu-toggle" @click.stop="toggleMenu">⚙</button>
          <div v-if="menuOpen" class="topbar-dropdown">
            <button @click="openSettings(); closeMenu()">⚙ {{ $t('menu.settings') }}</button>
            <button @click="toggleTheme(); closeMenu()">{{ themeIsLight ? '☾' : '☀' }} {{ $t('menu.theme') }} · {{ themeIsLight ? $t('menu.theme_dark') : $t('menu.theme_light') }}</button>
            <button @click="toggleLang(); closeMenu()">🌐 {{ $t('menu.language') }} · {{ langLabel }}</button>
            <button @click="switchMode(state.viewMode === 'board' ? 'chat' : 'board'); closeMenu()">⇄ {{ $t('menu.mode') }} · {{ state.viewMode === 'board' ? $t('mode.chat') : $t('mode.board') }}</button>
            <div class="topbar-dropdown-sep"></div>
            <button v-if="state.auth.logged_in" @click="logout">🚪 {{ $t('menu.logout') }}</button>
            <button v-else @click="location.href='/login'">🔑 {{ $t('menu.login') }}</button>
            <button @click="state.showHelp = true; closeMenu()">? {{ $t('menu.help') }}</button>
            <div class="topbar-dropdown-sep"></div>
            <a class="topbar-dropdown-link" href="https://github.com/ahkimkoo/hermes-taskboard" target="_blank" rel="noopener">
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" style="vertical-align:middle"><path fill="currentColor" d="M12 .5C5.73.5.5 5.73.5 12c0 5.07 3.29 9.37 7.86 10.89.57.11.78-.25.78-.55 0-.27-.01-.99-.02-1.95-3.2.69-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.2 1.77 1.2 1.03 1.77 2.71 1.26 3.37.96.1-.74.4-1.26.73-1.55-2.56-.29-5.25-1.28-5.25-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.05 11.05 0 0 1 5.79 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.43-2.69 5.41-5.26 5.69.41.35.77 1.04.77 2.1 0 1.52-.01 2.75-.01 3.12 0 .3.21.66.79.55A11.51 11.51 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z"/></svg>
              {{ $t('menu.code') }}
              <span class="topbar-dropdown-version">{{ appVersion }}</span>
            </a>
          </div>
        </div>
      </div>

      <template v-if="state.viewMode === 'board'">
        <div class="board-tabs" v-if="isMobile">
          <button v-for="c in columns" :key="c" :class="{active: c === state.mobileColumn}" @click="state.mobileColumn = c">
            {{ $t('col.' + c) }}
            <span class="tab-count-badge" v-if="(grouped[c] || []).length">{{ (grouped[c] || []).length }}</span>
          </button>
        </div>

        <div class="board">
          <column v-for="c in columns" :key="c"
                  :class="{'hidden-mobile': isMobile && c !== state.mobileColumn}"
                  :status="c" :tasks="grouped[c] || []"
                  :header-action="c === 'draft'"
                  @open-task="id => state.openTaskId = id">
            <template #action v-if="c === 'draft'">
              <button class="primary small" @click="state.showNewTask = true">+ {{ $t('action.new_task') }}</button>
            </template>
          </column>
        </div>

        <!-- Mobile floating action button -->
        <button v-if="isMobile" class="new-task-fab primary"
                :title="$t('action.new_task')"
                @click="state.showNewTask = true">＋</button>
      </template>

      <chat-view v-else></chat-view>

      <help-modal v-if="state.showHelp" @close="state.showHelp = false"></help-modal>

      <!-- Mobile floating action button -->
      <button v-if="isMobile" class="new-task-fab primary"
              :title="$t('action.new_task')"
              @click="state.showNewTask = true">＋</button>

      <task-modal v-if="state.openTaskId"
                  :task-id="state.openTaskId"
                  @close="state.openTaskId = null"
                  @refresh="doRefresh"></task-modal>
      <new-task-modal v-if="state.showNewTask"
                      @close="state.showNewTask = false"
                      @created="onCreated"></new-task-modal>
      <settings-modal v-if="state.showSettings"
                      @close="closeSettings"></settings-modal>

      <div class="toasts">
        <div v-for="tt in state.toasts" :key="tt.id" class="toast" :class="tt.kind">{{ tt.msg }}</div>
      </div>

    </div>
  `,
  mounted() {
    this.subscribeBoard();
    window.addEventListener('resize', () => this.$forceUpdate());
    this._menuOutsideClick = (e) => {
      if (this.menuOpen && !e.target.closest('.topbar-menu-wrapper')) this.menuOpen = false;
    };
    document.addEventListener('click', this._menuOutsideClick);
  },
  beforeUnmount() {
    if (this._menuOutsideClick) document.removeEventListener('click', this._menuOutsideClick);
  },
  methods: {
    toggleMenu() { this.menuOpen = !this.menuOpen; },
    closeMenu() { this.menuOpen = false; },
    switchMode(mode) { setViewMode(mode); },
    openSettings() {
      // Ensure stale state from a prior open doesn't prevent reopening (#12).
      // We assign false → true so Vue always sees the transition.
      state.showSettings = false;
      this.$nextTick(() => { state.showSettings = true; });
    },
    closeSettings() { state.showSettings = false; },
    async toggleLang() {
      const next = currentLang.value === 'zh-CN' ? 'en' : 'zh-CN';
      await setLanguage(next);
      state.preferences.language = next;
      try { await api('/api/preferences', { method: 'PUT', body: state.preferences }); } catch {}
    },
    toggleTheme() { saveTheme(state.preferences.theme === 'light' ? 'dark' : 'light'); },
    async logout() { await api('/api/auth/logout', { method: 'POST' }); location.href = '/login'; },
    onCreated() { refreshTasks(); },
    doRefresh() { refreshAll(); },
    subscribeBoard() {
      sseSubscribe('/api/stream/board', (evt) => {
        refreshTasks();
        if (!evt) return;
        if (evt.event === 'settings_updated') refreshSettings();
        if (evt.state === 'running') playSound('execute_start');
        if (evt.state === 'needs_input') playSound('needs_input');
        if (evt.state === 'completed') playSound('done');
      });
    },
  },
};

(async () => {
  await initI18n();
  await refreshAuth();
  await refreshAll();
  applyTheme(state.preferences.theme || 'dark');

  const app = createApp(App);
  // Reactive $t that tracks currentLang automatically.
  app.config.globalProperties.$t = t;
  app.mount('#app');
})();
