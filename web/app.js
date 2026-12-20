// ── API helper ────────────────────────────────────────────────────────────────
async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.body    = JSON.stringify(body);
    opts.headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status}`);
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}

const DEFAULT_OLLAMA_ENDPOINT = 'http://localhost:11434';
let OLLAMA = DEFAULT_OLLAMA_ENDPOINT;
let _ollamaHostCache = { url: null, ts: 0 };

// Picks the first reachable host from a comma-separated endpoint setting
// (default: localhost only — real candidates come from settings.endpoint,
// built server-side from network_hosts), caching the winner for 20s.
async function resolveOllama() {
  const candidates = (OLLAMA || DEFAULT_OLLAMA_ENDPOINT).split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
  if (candidates.length <= 1) return candidates[0] || 'http://localhost:11434';
  const now = Date.now();
  if (_ollamaHostCache.url && now - _ollamaHostCache.ts < 20000) return _ollamaHostCache.url;
  for (const url of candidates) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      await fetch(`${url}/api/tags`, { signal: ctrl.signal });
      clearTimeout(timer);
      _ollamaHostCache = { url, ts: now };
      return url;
    } catch (_) {}
  }
  return candidates[0];
}

// Host capacity ('full' vs 'limited') drives per-agent fallback-model and
// Settings' secondary-default-agent selection — see `hosts` (loaded via
// loadHosts()). A resolved URL with no matching network_hosts row (e.g. the
// always-appended localhost catch-all) is treated as 'limited', since it's
// the last-resort rung of the fallback chain.
function capacityForUrl(url) {
  if (!url) return 'limited';
  try {
    const u = new URL(url);
    const port = parseInt(u.port || '11434', 10);
    const host = (typeof hosts !== 'undefined' ? hosts : []).find(h => h.ip === u.hostname && h.ollamaPort === port);
    return host ? (host.capacity || 'full') : 'limited';
  } catch (_) {
    return 'limited';
  }
}

async function currentCapacity() {
  return capacityForUrl(await resolveOllama());
}

function pickModel(agent, capacity) {
  return (capacity === 'limited' && agent?.fallbackModel) ? agent.fallbackModel : agent?.model;
}

function pickDefaultAgentId(capacity) {
  return (capacity === 'limited' && settings.defaultAgentIdFallback) ? settings.defaultAgentIdFallback : settings.defaultAgentId;
}

let state    = { threads: [], activeId: null, model: '', selectedAgentId: null };
let models   = [];
let agents   = [];
let tasks    = [];
const CODE_SERVER_DEFAULT = `${location.protocol}//${location.hostname}:5001`; // code-server always runs on the same host as this app
const DEFAULT_THEME = {
  bg:      '#0d1117',
  surface: '#1b2338',
  text:    '#adb1bd',
  accent:  '#e8961e',
  danger:  '#e05c6b',
  success: '#4ade80',
  warn:    '#e8b84b',
};
let settings = { endpoint: OLLAMA, showTokenStats: true, showThinking: true, timeoutHours: 5, pipelineManagerModel: '', pipelineMaxRetries: 3, brainPrePrompt: '', agentPrePrompt: '', chatPrePrompt: '', codeServerUrl: CODE_SERVER_DEFAULT, defaultAgentId: '', defaultAgentIdFallback: '', userName: '', codeGhostTextTier: 'local', editErrorContentLimit: 8000, applyModel: '' };

let abortController = null;
let isGenerating    = false;
let activeAgentId   = null;  // in Agents section
let activeTaskId    = null;
let runningTaskId   = null;
let activeSection   = 'home';
const sectionScrolls = {};

// ── DOM refs ──────────────────────────────────────────────────────────────────
const threadList      = document.getElementById('thread-list');
const newChatBtn      = document.getElementById('new-chat-btn');
const newTempChatBtn  = document.getElementById('new-temp-chat-btn');
const agentSelect  = document.getElementById('agent-select');
const modelSelect  = document.getElementById('model-select');
const clearBtn     = document.getElementById('clear-btn');
const systemPrompt = document.getElementById('system-prompt');
const chatWindow   = document.getElementById('chat-window');
const userInput    = document.getElementById('user-input');
const abandonBtn   = document.getElementById('abandon-btn');
const attachFileBtn        = document.getElementById('attach-file-btn');
const attachFileInput      = document.getElementById('attach-file-input');
const attachStagingStrip   = document.getElementById('attach-staging-strip');
const changeWorkfolderBtn  = document.getElementById('attach-folder-btn');
const chatStaging = createAttachmentStaging(attachStagingStrip);
const sendBtn      = document.getElementById('send-btn');
const chatSidebar        = document.getElementById('sidebar');
const sidebarToggleBtn    = document.getElementById('sidebar-toggle-btn');
const threadSwitcherBtn   = document.getElementById('thread-switcher-btn');
const mobileNavToggle   = document.getElementById('mobile-nav-toggle');
const mobileNavBackdrop = document.getElementById('mobile-nav-backdrop');
const navRailEl         = document.getElementById('nav-rail');

function closeMobileNav() {
  navRailEl.classList.remove('open');
  mobileNavBackdrop.classList.remove('open');
}
mobileNavToggle.addEventListener('click', () => {
  navRailEl.classList.toggle('open');
  mobileNavBackdrop.classList.toggle('open');
});
mobileNavBackdrop.addEventListener('click', closeMobileNav);

// Chat/Models/Pipelines each have their own overlay sidebar drawer
// (bindMobileSidebarToggle(), below). Their section is display:none while
// inactive, so a drawer left open via .mobile-open never leaks into another
// section — but without this reset it stays open and pops back up
// unprompted the next time that same section is revisited. Mirrors
// closeMobileNav()'s always-reset-on-switch behavior for the nav drawer.
function closeMobileSidebarDrawers() {
  document.querySelectorAll('.mobile-sidebar-backdrop.open').forEach(el => el.classList.remove('open'));
  document.querySelectorAll('#sidebar.mobile-open, #models-sidebar.mobile-open, #pipe-sidebar.mobile-open')
    .forEach(el => el.classList.remove('mobile-open'));
}

const MOBILE_BACK_RESET = {
  agents: () => {
    activeAgentId = null;
    document.getElementById('agents-main').innerHTML = '<p class="empty-state">Select an agent or create a new one</p>';
    renderAgentList();
  },
  skills: () => {
    activeSkillId = null;
    document.getElementById('skills-main').innerHTML = '<p class="empty-state">Select a skill or create a new one</p>';
    renderSkillList();
  },
  tasks: () => {
    activeTaskId = null;
    document.getElementById('tasks-main').innerHTML = '<p class="empty-state">Select a task or create a new one</p>';
    renderTaskList();
  },
  plans: () => {
    activePlanName = null;
    document.getElementById('plans-main').innerHTML = '<p class="empty-state">Select a plan or create a new one</p>';
    renderPlanList();
  },
};
document.querySelectorAll('.mobile-back-btn').forEach(btn => {
  btn.addEventListener('click', () => MOBILE_BACK_RESET[btn.dataset.target]?.());
});

const threadSwitcherName  = document.getElementById('thread-switcher-name');
const threadSwitcherMenu  = document.getElementById('thread-switcher-menu');
const toolbarMoreBtn      = document.getElementById('toolbar-more-btn');
const toolbarMoreMenu     = document.getElementById('toolbar-more-menu');
const systemPromptToggleBtn = document.getElementById('system-prompt-toggle-btn');
const systemPromptPanel   = document.getElementById('system-prompt-panel');
const homeGreeting     = document.getElementById('home-greeting');
const homeInput        = document.getElementById('home-input');
const homeAgentSelect  = document.getElementById('home-agent-select');
const homeModelSelect  = document.getElementById('home-model-select');
const homeSendBtn      = document.getElementById('home-send-btn');
const homeRecent       = document.getElementById('home-recent');
const homeAttachFileBtn      = document.getElementById('home-attach-file-btn');
const homeAttachFileInput    = document.getElementById('home-attach-file-input');
const homeAttachStagingStrip = document.getElementById('home-attach-staging-strip');
const homeStaging = createAttachmentStaging(homeAttachStagingStrip);

// ── Helpers ───────────────────────────────────────────────────────────────────
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Section routing ───────────────────────────────────────────────────────────
function switchSection(name) {
  closeMobileNav();
  closeMobileSidebarDrawers();
  // Note: this deliberately does NOT reset the drill-down selection state
  // (activeAgentId/activeSkillId/activeTaskId/activePlanName + detail-pane
  // content). Unlike the drawers, drill-down is pure DOM-state-driven and
  // matches desktop's "last selection stays shown" behavior; the always-
  // visible "← Back" button is the escape hatch back to the list.
  const curEl = document.getElementById(`section-${activeSection}`);
  const scrollable = curEl?.querySelector('#chat-window, .editor-area, #settings-main, #home-chat-window, #dbg-log-body');
  if (scrollable) sectionScrolls[activeSection] = scrollable.scrollTop;
  if (activeSection === 'debug') stopDebug();
  if (activeSection === 'hosts') stopHostsPolling();
  if (activeSection === 'settings') applyTheme(settings.theme || DEFAULT_THEME);

  document.querySelectorAll('.section').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(el => el.classList.remove('active'));
  document.getElementById(`section-${name}`).classList.add('active');
  document.querySelector(`.nav-btn[data-section="${name}"]`).classList.add('active');
  activeSection = name;

  const newEl = document.getElementById(`section-${name}`);
  const newScrollable = newEl?.querySelector('#chat-window, .editor-area, #settings-main, #home-chat-window, #dbg-log-body');
  if (newScrollable && sectionScrolls[name] != null) {
    newScrollable.scrollTop = sectionScrolls[name];
  } else if (name === 'chat') {
    // The thread was rendered while the section was hidden (scrollHeight 0),
    // so its scroll-to-bottom never took: open on the latest message.
    chatScrollToBottom();
  }

  if (name === 'home')     initHome();
  if (name === 'agents')   renderAgentList();
  if (name === 'skills')   loadSkills().then(() => renderSkillList());
  if (name === 'tasks')    loadTasks().then(() => renderTaskList());
  if (name === 'plans')    loadPlanList().then(() => renderPlanList());
  if (name === 'pipelines') { initPipeCanvas(); loadPipelines().then(renderPipeList); }
  if (name === 'debug')    { initDebug(); loadBrainPanel(); }
  if (name === 'models')   initModels();
  if (name === 'hosts')    initHosts();
  if (name === 'code')     initCode();
  if (name === 'settings') loadSettings().then(initSettingsForm);
}

document.querySelectorAll('.nav-btn').forEach(btn => {
  btn.addEventListener('click', () => switchSection(btn.dataset.section));
});

// ── Theme ─────────────────────────────────────────────────────────────────────
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex({ r, g, b }) {
  const clamp = v => Math.max(0, Math.min(255, Math.round(v)));
  return '#' + [r, g, b].map(v => clamp(v).toString(16).padStart(2, '0')).join('');
}

function isValidHex(str) {
  return /^#?[0-9a-f]{6}$/i.test((str || '').trim());
}

function normalizeHex(str) {
  const t = str.trim().toLowerCase();
  return t.startsWith('#') ? t : '#' + t;
}

function mixHex(hexA, hexB, t) {
  const a = hexToRgb(hexA), b = hexToRgb(hexB);
  return rgbToHex({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

function darkenHex(hex, amount) {
  const c = hexToRgb(hex);
  return rgbToHex({ r: c.r * (1 - amount), g: c.g * (1 - amount), b: c.b * (1 - amount) });
}

function hexToRgbaString(hex, alpha) {
  const c = hexToRgb(hex);
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha})`;
}

function applyTheme(theme) {
  const t = { ...DEFAULT_THEME, ...theme };
  const root = document.documentElement.style;

  const bg2 = mixHex(t.bg, t.surface, 0.4);
  const bg3 = t.surface;
  const accentH = darkenHex(t.accent, 0.15);
  const accentLight = mixHex(t.accent, '#ffffff', 0.15);
  const textDim = mixHex(t.text, t.bg, 0.5);

  root.setProperty('--bg', t.bg);
  root.setProperty('--bg2', bg2);
  root.setProperty('--bg3', bg3);
  root.setProperty('--surface', t.surface);
  root.setProperty('--text', t.text);
  root.setProperty('--text-dim', textDim);
  root.setProperty('--text-muted', textDim);
  root.setProperty('--accent', t.accent);
  root.setProperty('--accent-h', accentH);
  root.setProperty('--danger', t.danger);
  root.setProperty('--success', t.success);
  root.setProperty('--warn', t.warn);

  root.setProperty('--glow-accent', `0 0 16px 2px ${hexToRgbaString(t.accent, 0.30)}`);
  root.setProperty('--grad-accent', `linear-gradient(135deg, ${accentLight} 0%, ${t.accent} 55%, ${accentH} 100%)`);
  root.setProperty('--glass-bg2', hexToRgbaString(bg2, 0.72));
  root.setProperty('--glass-bg3', hexToRgbaString(bg3, 0.72));
}

// ── Settings ──────────────────────────────────────────────────────────────────

// Settings > Agent loop: surfaces that use the new loop (agent/loop.py).
const AGENT_LOOP_SURFACES = ['chat', 'brain', 'editor', 'pipeline'];

// Engines (Settings > Engines): OpenAI-compatible servers next to Ollama.
function renderEngineRows(list) {
  const box = document.getElementById('engines-list');
  if (!box) return;
  box.innerHTML = '';
  list.forEach(addEngineRow);
}
function addEngineRow(e = {}) {
  const row = document.createElement('div');
  row.className = 'settings-field engine-row';
  row.innerHTML = `
    <input type="text" class="engine-name" placeholder="Name (e.g. Basalt)" value="${escHtml(e.name || '')}">
    <input type="text" class="engine-url" placeholder="http://host:8080/v1" value="${escHtml(e.base_url || '')}">
    <input type="password" class="engine-key" placeholder="API key (optional)" autocomplete="off" value="${escHtml(e.api_key || '')}">
    <input type="text" class="engine-manager" placeholder="Basalt manager (optional), http://host:8081" value="${escHtml(e.manager || '')}">
    <button type="button" class="btn-sm engine-remove" title="Remove">✕</button>`;
  row.querySelector('.engine-remove').addEventListener('click', () => row.remove());
  document.getElementById('engines-list').appendChild(row);
}
function readEngineRows() {
  return [...document.querySelectorAll('#engines-list .engine-row')].map(r => {
    const name = r.querySelector('.engine-name').value.trim();
    return {
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'engine',
      name,
      base_url: r.querySelector('.engine-url').value.trim(),
      api_key: r.querySelector('.engine-key').value.trim(),
      manager: r.querySelector('.engine-manager').value.trim(),
    };
  }).filter(e => e.name && e.base_url);
}
document.getElementById('engine-add-btn')?.addEventListener('click', () => addEngineRow());

async function loadSettings() {
  try {
    const data = await api('GET', '/api/settings');
    settings = { ...settings, ...data };
  } catch (_) {}
  OLLAMA = settings.endpoint || DEFAULT_OLLAMA_ENDPOINT;
}

function saveSettings() {
  OLLAMA = settings.endpoint || DEFAULT_OLLAMA_ENDPOINT;
  return api('POST', '/api/settings', settings);
}

function initSettingsForm() {
  document.getElementById('setting-name').value           = settings.userName || '';
  document.getElementById('setting-endpoint').value      = settings.endpoint;
  document.getElementById('setting-timeout').value       = settings.timeoutHours;
  document.getElementById('setting-token-stats').checked = settings.showTokenStats;
  document.getElementById('setting-thinking').checked    = settings.showThinking;
  const antKey = document.getElementById('setting-anthropic-key');
  if (antKey) antKey.value = settings.anthropicApiKey || '';
  const oaiKey = document.getElementById('setting-openai-key');
  if (oaiKey) oaiKey.value = settings.openaiApiKey || '';
  renderEngineRows(settings.engines || []);
  // Unset means the default: the new loop everywhere.
  const loopOn = Array.isArray(settings.newAgentLoop) ? settings.newAgentLoop : AGENT_LOOP_SURFACES;
  for (const surface of AGENT_LOOP_SURFACES) {
    const box = document.getElementById(`setting-loop-${surface}`);
    if (box) box.checked = loopOn.includes(surface);
  }
  const maxSteps = document.getElementById('setting-agent-max-steps');
  if (maxSteps) maxSteps.value = settings.agentMaxSteps || 200;
  const pmSel = document.getElementById('setting-pipeline-model');
  if (pmSel) {
    pmSel.innerHTML = modelOptionsHtml(settings.pipelineManagerModel);
    if (settings.pipelineManagerModel && models.includes(settings.pipelineManagerModel))
      pmSel.value = settings.pipelineManagerModel;
  }
  const retEl = document.getElementById('setting-pipeline-retries');
  if (retEl) retEl.value = settings.pipelineMaxRetries ?? 3;
  const pipeFolder = document.getElementById('setting-pipelines-folder');
  if (pipeFolder) pipeFolder.value = settings.pipelinesFolder || '';

  const agentPP = document.getElementById('setting-agent-preprompt');
  if (agentPP) agentPP.value = settings.agentPrePrompt ?? '';
  const chatPP  = document.getElementById('setting-chat-preprompt');
  if (chatPP)  chatPP.value  = settings.chatPrePrompt  ?? '';
  const csUrl = document.getElementById('setting-code-server-url');
  if (csUrl) csUrl.value = settings.codeServerUrl || CODE_SERVER_DEFAULT;

  const defModelSel = document.getElementById('setting-default-model');
  if (defModelSel) {
    defModelSel.innerHTML = '<option value="">First GPU-engine model (automatic)</option>' + modelOptionsHtml(settings.homeModel || '');
    defModelSel.value = settings.homeModel || '';
  }
  const defAgentSel = document.getElementById('setting-default-agent');
  if (defAgentSel) {
    defAgentSel.innerHTML = '<option value="">No agent</option>' +
      agents.map(a => `<option value="${a.id}">${escHtml(a.name)}</option>`).join('');
    defAgentSel.value = settings.defaultAgentId || '';
  }
  const defAgentFallbackSel = document.getElementById('setting-default-agent-fallback');
  if (defAgentFallbackSel) {
    defAgentFallbackSel.innerHTML = '<option value="">No agent</option>' +
      agents.map(a => `<option value="${a.id}">${escHtml(a.name)}</option>`).join('');
    defAgentFallbackSel.value = settings.defaultAgentIdFallback || '';
  }

  const ghostTierSel = document.getElementById('setting-code-ghost-tier');
  if (ghostTierSel) {
    ghostTierSel.innerHTML = TIER_OPTIONS.map(t =>
      `<option value="${t}"${(settings.codeGhostTextTier || 'local') === t ? ' selected' : ''}>${TIER_LABELS[t]}</option>`
    ).join('');
  }

  const editLimitEl = document.getElementById('setting-edit-error-content-limit');
  if (editLimitEl) editLimitEl.value = settings.editErrorContentLimit ?? 8000;

  const applyModelEl = document.getElementById('setting-apply-model');
  if (applyModelEl) applyModelEl.value = settings.applyModel || '';

  const embModelEl = document.getElementById('setting-embedding-model');
  if (embModelEl) embModelEl.value = settings.embeddingModel || 'nomic-embed-text';
  const skillThreshEl = document.getElementById('setting-skill-threshold');
  if (skillThreshEl) skillThreshEl.value = settings.skillMatchThreshold ?? 0.75;

  initThemeForm();
}

const THEME_FIELDS = ['bg', 'surface', 'text', 'accent', 'danger', 'success', 'warn'];
let themeDraft = { ...DEFAULT_THEME };

function setThemeFieldValue(key, hex) {
  document.getElementById(`setting-theme-${key}`).value = hex;
  document.getElementById(`setting-theme-${key}-swatch`).value = hex;
}

function initThemeForm() {
  themeDraft = { ...DEFAULT_THEME, ...(settings.theme || {}) };
  THEME_FIELDS.forEach(key => setThemeFieldValue(key, themeDraft[key]));
}

THEME_FIELDS.forEach(key => {
  const textEl = document.getElementById(`setting-theme-${key}`);
  const swatchEl = document.getElementById(`setting-theme-${key}-swatch`);

  textEl.addEventListener('input', () => {
    if (!isValidHex(textEl.value)) return;
    const hex = normalizeHex(textEl.value);
    themeDraft[key] = hex;
    swatchEl.value = hex;
    applyTheme(themeDraft);
  });

  swatchEl.addEventListener('input', () => {
    themeDraft[key] = swatchEl.value;
    textEl.value = swatchEl.value;
    applyTheme(themeDraft);
  });
});

document.getElementById('theme-reset-btn').addEventListener('click', () => {
  themeDraft = { ...DEFAULT_THEME };
  THEME_FIELDS.forEach(key => setThemeFieldValue(key, themeDraft[key]));
  applyTheme(themeDraft);
});

document.getElementById('save-settings-btn').addEventListener('click', () => {
  settings.userName              = document.getElementById('setting-name').value.trim();
  settings.endpoint              = document.getElementById('setting-endpoint').value.trim() || DEFAULT_OLLAMA_ENDPOINT;
  settings.timeoutHours          = parseFloat(document.getElementById('setting-timeout').value) || 0;
  settings.showTokenStats        = document.getElementById('setting-token-stats').checked;
  settings.showThinking          = document.getElementById('setting-thinking').checked;
  settings.pipelineManagerModel  = document.getElementById('setting-pipeline-model')?.value || '';
  settings.pipelineMaxRetries    = parseInt(document.getElementById('setting-pipeline-retries')?.value, 10) || 3;
  const pipeFolderEl = document.getElementById('setting-pipelines-folder');
  if (pipeFolderEl) settings.pipelinesFolder = pipeFolderEl.value.trim().replace(/\/+$/, '');
  settings.agentPrePrompt        = document.getElementById('setting-agent-preprompt')?.value ?? '';
  settings.chatPrePrompt         = document.getElementById('setting-chat-preprompt')?.value  ?? '';
  settings.anthropicApiKey       = document.getElementById('setting-anthropic-key')?.value  ?? '';
  settings.openaiApiKey          = document.getElementById('setting-openai-key')?.value     ?? '';
  settings.engines               = readEngineRows();
  settings.newAgentLoop          = AGENT_LOOP_SURFACES.filter(s => document.getElementById(`setting-loop-${s}`)?.checked);
  const maxStepsVal = parseInt(document.getElementById('setting-agent-max-steps')?.value, 10);
  settings.agentMaxSteps         = Number.isNaN(maxStepsVal) ? 200 : Math.max(1, Math.min(500, maxStepsVal));
  settings.codeServerUrl         = document.getElementById('setting-code-server-url')?.value.trim() || CODE_SERVER_DEFAULT;
  settings.defaultAgentId        = document.getElementById('setting-default-agent')?.value || '';
  settings.homeModel             = document.getElementById('setting-default-model')?.value || '';
  settings.defaultAgentIdFallback = document.getElementById('setting-default-agent-fallback')?.value || '';
  settings.codeGhostTextTier    = document.getElementById('setting-code-ghost-tier')?.value || 'local';
  const editLimitVal = parseInt(document.getElementById('setting-edit-error-content-limit')?.value, 10);
  settings.editErrorContentLimit = Number.isNaN(editLimitVal) ? 8000 : editLimitVal;
  settings.applyModel            = document.getElementById('setting-apply-model')?.value.trim() || '';
  settings.embeddingModel       = document.getElementById('setting-embedding-model')?.value.trim() || 'nomic-embed-text';
  const skillThreshVal = parseFloat(document.getElementById('setting-skill-threshold')?.value);
  settings.skillMatchThreshold  = Number.isNaN(skillThreshVal) ? 0.75 : skillThreshVal;
  settings.theme = { ...themeDraft };
  const btn = document.getElementById('save-settings-btn');
  btn.disabled = true;
  saveSettings()
    .then(() => { btn.textContent = 'Saved!'; setTimeout(() => { btn.textContent = 'Save'; btn.disabled = false; }, 1500); })
    .catch(e  => { btn.textContent = 'Error!'; btn.disabled = false; console.error('Settings save failed:', e); });
});

document.getElementById('export-data-btn').addEventListener('click', async () => {
  try {
    const data = await api('GET', '/api/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ollama-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  } catch (e) { alert(`Export failed: ${e.message}`); }
});

document.getElementById('import-data-btn').addEventListener('click', () => {
  document.getElementById('import-file').click();
});

document.getElementById('import-file').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async ev => {
    try {
      const data = JSON.parse(ev.target.result);
      await api('POST', '/api/import', data);
      location.reload();
    } catch { alert('Import failed — invalid backup file.'); }
  };
  reader.readAsText(file);
  e.target.value = '';
});

document.getElementById('clear-data-btn').addEventListener('click', async () => {
  if (!confirm('Delete all chats, agents, tasks, and settings? This cannot be undone.')) return;
  await api('DELETE', '/api/data');
  location.reload();
});

document.getElementById('system-update-btn').addEventListener('click', () => {
  document.getElementById('system-update-file').click();
});

document.getElementById('system-update-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!confirm(`Update Atlantis from ${file.name}? The app will restart when this finishes.`)) return;
  try {
    const buf = await file.arrayBuffer();
    const res = await fetch('/api/system/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: buf,
    });
    const data = await res.json();
    if (data.error) { alert(`Update failed: ${data.error}`); return; }
    alert('Update applied — restarting now.');
  } catch (err) {
    alert(`Update failed: ${err.message}`);
  } finally {
    e.target.value = '';
  }
});

document.getElementById('system-restart-btn').addEventListener('click', async () => {
  if (!confirm('Restart Atlantis now?')) return;
  await api('POST', '/api/system/restart', {}).catch(() => {});
  alert('Restarting — this page will stop responding for a few seconds.');
});

document.getElementById('system-stop-btn').addEventListener('click', async () => {
  if (!confirm('Stop Atlantis? You will need to run start.sh/start.command/start.bat to bring it back up.')) return;
  await api('POST', '/api/system/stop', {}).catch(() => {});
  alert('Stopping now.');
});

// ── Agents ────────────────────────────────────────────────────────────────────
async function loadAgents() {
  try { agents = await api('GET', '/api/agents'); } catch (_) {}
  if (!Array.isArray(agents)) agents = [];
}

async function createAgent() {
  const agent = { id: uid(), name: 'New agent', model: state.model || '', fallbackModel: '', systemPrompt: '', temperature: 0.7, topP: 0.9, contextLen: 4096, tools: { files: false, web: false, shell: false, browser: false }, role: '', agentGoal: '', expectedOutput: '' };
  agents.unshift(agent);
  activeAgentId = agent.id;
  await api('POST', '/api/agents', agent).catch(() => {});
  refreshAgentDropdown();
  renderAgentList();
  renderAgentEditor(agent);
}

async function deleteAgent(id) {
  if (!confirm('Delete this agent?')) return;
  agents = agents.filter(a => a.id !== id);
  if (activeAgentId === id) activeAgentId = agents[0]?.id || null;
  api('DELETE', `/api/agents/${id}`).catch(() => {});
  refreshAgentDropdown();
  renderAgentList();
  renderAgentEditor(agents.find(a => a.id === activeAgentId) || null);
}

function saveAgentFromForm(id) {
  const agent = agents.find(a => a.id === id);
  if (!agent) return;
  agent.name         = document.getElementById('agent-name').value.trim() || 'Unnamed';
  agent.model        = document.getElementById('agent-model').value;
  agent.fallbackModel = document.getElementById('agent-fallback-model').value;
  agent.systemPrompt = document.getElementById('agent-system-prompt').value;
  agent.temperature  = parseFloat(document.getElementById('agent-temperature').value);
  agent.topP         = parseFloat(document.getElementById('agent-top-p').value);
  agent.contextLen   = parseInt(document.getElementById('agent-context').value, 10);
  const thinkVal = document.getElementById('agent-think').value;
  agent.think = thinkVal === 'on' ? true : thinkVal === 'off' ? false : null;
  agent.tools        = {
    files:   document.getElementById('agent-tool-files').checked,
    web:     document.getElementById('agent-tool-web').checked,
    shell:   document.getElementById('agent-tool-shell').checked,
    browser: document.getElementById('agent-tool-browser').checked,
  };
  agent.role          = document.getElementById('agent-role').value.trim();
  agent.agentGoal      = document.getElementById('agent-goal').value;
  agent.expectedOutput = document.getElementById('agent-expected-output').value;
  api('PUT', `/api/agents/${id}`, agent).catch(() => {});
  refreshAgentDropdown();
  renderAgentList();
  const btn = document.getElementById('save-agent-btn');
  if (btn) { btn.textContent = 'Saved!'; setTimeout(() => { btn.textContent = 'Save agent'; }, 1500); }
}

const BRAIN_AGENT_ID = '__brain__';

function renderAgentList() {
  threadList; // ensure chat refs don't shadow
  const list = document.getElementById('agent-list');
  list.innerHTML = '';

  const brainLi = document.createElement('li');
  brainLi.className = 'agent-brain-pinned' + (activeAgentId === BRAIN_AGENT_ID ? ' active' : '');
  const brainName = document.createElement('span');
  brainName.className = 'item-name';
  brainName.textContent = '⚡ Brain';
  const brainSub = document.createElement('span');
  brainSub.className = 'item-sub';
  brainSub.textContent = 'System assistant';
  brainLi.appendChild(brainName);
  brainLi.appendChild(brainSub);
  brainLi.addEventListener('click', () => {
    activeAgentId = BRAIN_AGENT_ID;
    renderAgentList();
    renderAgentEditor({ id: BRAIN_AGENT_ID });
  });
  list.appendChild(brainLi);

  agents.forEach(agent => {
    const li = document.createElement('li');
    li.className = agent.id === activeAgentId ? 'active' : '';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'item-name';
    nameSpan.textContent = agent.name;

    const subSpan = document.createElement('span');
    subSpan.className = 'item-sub';
    subSpan.textContent = agent.model || '—';

    li.appendChild(nameSpan);
    li.appendChild(subSpan);
    li.addEventListener('click', () => {
      activeAgentId = agent.id;
      renderAgentList();
      renderAgentEditor(agent);
    });
    list.appendChild(li);
  });
}

function renderAgentEditor(agent) {
  const main = document.getElementById('agents-main');
  if (!agent) {
    main.innerHTML = '<p class="empty-state">Select an agent or create a new one</p>';
    return;
  }
  if (agent.id === BRAIN_AGENT_ID) {
    main.innerHTML = `
      <div class="editor-form">
        <div class="editor-field">
          <label>Name</label>
          <input type="text" value="Brain" disabled>
        </div>
        <div class="editor-field">
          <label>System prompt</label>
          <textarea id="brain-system-prompt" rows="10" placeholder="Leave blank to use the built-in Brain intro…">${escHtml(settings.brainPrePrompt || '')}</textarea>
          <div class="editor-hint">Brain has no model/temperature/tool settings here — its model is chosen live from the Home toolbar, and it always has full file (projects/) and web access.</div>
        </div>
        <div class="editor-actions">
          <button id="save-agent-btn" class="btn-primary">Save agent</button>
        </div>
      </div>`;
    document.getElementById('save-agent-btn').addEventListener('click', () => {
      settings.brainPrePrompt = document.getElementById('brain-system-prompt').value;
      saveSettings();
      const btn = document.getElementById('save-agent-btn');
      btn.textContent = 'Saved!';
      setTimeout(() => { btn.textContent = 'Save agent'; }, 1500);
    });
    return;
  }
  main.innerHTML = `
    <div class="editor-form">
      <div class="editor-field">
        <label>Name</label>
        <input type="text" id="agent-name" value="${escHtml(agent.name)}">
      </div>
      <div class="editor-field">
        <label>Model</label>
        <select id="agent-model">
          ${modelOptionsHtml(agent.model)}
        </select>
      </div>
      <div class="editor-field">
        <label>Fallback model <span class="label-hint">(used when only limited-capacity hosts are reachable)</span></label>
        <select id="agent-fallback-model">
          <option value=""${!agent.fallbackModel ? ' selected' : ''}>Same as model above</option>
          ${modelOptionsHtml(agent.fallbackModel)}
        </select>
      </div>
      <div class="editor-field">
        <label>System prompt</label>
        <textarea id="agent-system-prompt" rows="6" placeholder="Enter system prompt...">${escHtml(agent.systemPrompt)}</textarea>
      </div>
      <div class="editor-field">
        <label>Temperature <span class="range-val" id="agent-temp-val">${agent.temperature}</span></label>
        <input type="range" id="agent-temperature" min="0" max="2" step="0.1" value="${agent.temperature}">
      </div>
      <div class="editor-field">
        <label>Top P <span class="range-val" id="agent-topp-val">${agent.topP}</span></label>
        <input type="range" id="agent-top-p" min="0" max="1" step="0.05" value="${agent.topP}">
      </div>
      <div class="editor-field">
        <label>Context length</label>
        <input type="number" id="agent-context" value="${agent.contextLen}" min="512" max="131072" step="512">
      </div>
      <div class="editor-field">
        <label>Thinking <span class="label-hint">(hybrid-reasoning models like qwen3 only, e.g. qwen3.5:0.8b)</span></label>
        <select id="agent-think">
          <option value="auto"${agent.think === null || agent.think === undefined ? ' selected' : ''}>Auto (model default)</option>
          <option value="on"${agent.think === true ? ' selected' : ''}>On</option>
          <option value="off"${agent.think === false ? ' selected' : ''}>Off (faster, for simple tasks)</option>
        </select>
        <div class="editor-hint">Off skips the model's internal reasoning step entirely — much faster, but only worth using for narrow, low-ambiguity tasks like grammar fixes. Ignored by models that don't support toggling it.</div>
      </div>
      <div class="editor-field">
        <label>Native tools <span class="label-hint">(Ollama function calling)</span></label>
        <div class="toggle-row">
          <label class="toggle-label"><input type="checkbox" id="agent-tool-files"${agent.tools?.files ? ' checked' : ''}> File system</label>
          <label class="toggle-label"><input type="checkbox" id="agent-tool-web"${agent.tools?.web   ? ' checked' : ''}> Web search &amp; fetch</label>
          <label class="toggle-label"><input type="checkbox" id="agent-tool-shell"${agent.tools?.shell ? ' checked' : ''}> Shell commands</label>
          <label class="toggle-label"><input type="checkbox" id="agent-tool-browser"${agent.tools?.browser ? ' checked' : ''}> Browser (web testing)</label>
        </div>
        <div class="editor-hint">Sent as Ollama <code>tools</code> array — model can call these directly without action blocks. Works with llama3.1, qwen2.5, mistral-nemo, etc. Shell runs real bash commands; Browser drives headless Chromium — grant with care.</div>
      </div>
      <div class="editor-section-label">Dynamic pipeline role <span class="label-hint">(only used when this agent is added to a dynamic pipeline's roster)</span></div>
      <div class="editor-field">
        <label>Role</label>
        <input type="text" id="agent-role" value="${escHtml(agent.role || '')}" placeholder="e.g. planner, developer, QA reviewer">
      </div>
      <div class="editor-field">
        <label>Goal</label>
        <textarea id="agent-goal" rows="2" placeholder="What this agent is responsible for, kept narrow so the orchestrator can enforce scope">${escHtml(agent.agentGoal || '')}</textarea>
      </div>
      <div class="editor-field">
        <label>Expected output</label>
        <textarea id="agent-expected-output" rows="2" placeholder="The shape of what this agent should hand back, e.g. a numbered task list">${escHtml(agent.expectedOutput || '')}</textarea>
      </div>
      <div class="editor-actions">
        <button id="delete-agent-btn" class="btn-danger">Delete</button>
        <button id="save-agent-btn" class="btn-primary">Save agent</button>
      </div>
    </div>`;

  document.getElementById('agent-temperature').addEventListener('input', e => {
    document.getElementById('agent-temp-val').textContent = e.target.value;
  });
  document.getElementById('agent-top-p').addEventListener('input', e => {
    document.getElementById('agent-topp-val').textContent = e.target.value;
  });
  document.getElementById('save-agent-btn').addEventListener('click', () => saveAgentFromForm(agent.id));
  document.getElementById('delete-agent-btn').addEventListener('click', () => deleteAgent(agent.id));
}

// ── Skills ────────────────────────────────────────────────────────────────────
let skills = [];
let activeSkillId = null;

async function loadSkills() {
  try { skills = await api('GET', '/api/skills'); } catch (_) {}
  if (!Array.isArray(skills)) skills = [];
}

async function createSkill() {
  const skill = { id: uid(), name: 'New skill', description: '', triggers: [], instructions: '' };
  skills.unshift(skill);
  activeSkillId = skill.id;
  await api('POST', '/api/skills', skill).catch(() => {});
  renderSkillList();
  renderSkillEditor(skill);
  refreshSkillDropdown();
}

async function deleteSkill(id) {
  if (!confirm('Delete this skill?')) return;
  skills = skills.filter(s => s.id !== id);
  if (activeSkillId === id) activeSkillId = skills[0]?.id || null;
  api('DELETE', `/api/skills/${id}`).catch(() => {});
  renderSkillList();
  renderSkillEditor(skills.find(s => s.id === activeSkillId) || null);
  refreshSkillDropdown();
}

function saveSkillFromForm(id) {
  const skill = skills.find(s => s.id === id);
  if (!skill) return;
  skill.name         = document.getElementById('skill-name').value.trim() || 'Unnamed';
  skill.description  = document.getElementById('skill-description').value;
  skill.triggers     = document.getElementById('skill-triggers').value.split(',').map(t => t.trim()).filter(Boolean);
  skill.instructions = document.getElementById('skill-instructions').value;
  api('PUT', `/api/skills/${id}`, skill).catch(() => {});
  renderSkillList();
  refreshSkillDropdown();
  const btn = document.getElementById('save-skill-btn');
  if (btn) { btn.textContent = 'Saved!'; setTimeout(() => { btn.textContent = 'Save skill'; }, 1500); }
}

function renderSkillList() {
  const list = document.getElementById('skill-list');
  list.innerHTML = '';
  skills.forEach(skill => {
    const li = document.createElement('li');
    li.className = skill.id === activeSkillId ? 'active' : '';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'item-name';
    nameSpan.textContent = skill.name;

    const subSpan = document.createElement('span');
    subSpan.className = 'item-sub';
    subSpan.textContent = skill.embeddingPending ? 'embedding pending…' : (skill.description || '—');

    li.appendChild(nameSpan);
    li.appendChild(subSpan);
    li.addEventListener('click', () => {
      activeSkillId = skill.id;
      renderSkillList();
      renderSkillEditor(skill);
    });
    list.appendChild(li);
  });
}

function renderSkillEditor(skill) {
  const main = document.getElementById('skills-main');
  if (!skill) {
    main.innerHTML = '<p class="empty-state">Select a skill or create a new one</p>';
    return;
  }
  main.innerHTML = `
    <div class="editor-form">
      <div class="editor-field">
        <label>Name</label>
        <input type="text" id="skill-name" value="${escHtml(skill.name)}">
      </div>
      <div class="editor-field">
        <label>Description</label>
        <textarea id="skill-description" rows="3" placeholder="What this skill is for...">${escHtml(skill.description || '')}</textarea>
      </div>
      <div class="editor-field">
        <label>Triggers <span class="label-hint">(comma-separated, used only if embedding matching is unavailable)</span></label>
        <input type="text" id="skill-triggers" value="${escHtml((skill.triggers || []).join(', '))}">
      </div>
      <div class="editor-field">
        <label>Instructions <span class="label-hint">(injected into the system prompt when this skill is active)</span></label>
        <textarea id="skill-instructions" rows="6" placeholder="Enter instructions...">${escHtml(skill.instructions || '')}</textarea>
      </div>
      <div class="editor-actions">
        <button id="delete-skill-btn" class="btn-danger">Delete</button>
        <button id="save-skill-btn" class="btn-primary">Save skill</button>
      </div>
    </div>`;
  document.getElementById('save-skill-btn').addEventListener('click', () => saveSkillFromForm(skill.id));
  document.getElementById('delete-skill-btn').addEventListener('click', () => deleteSkill(skill.id));
}

document.getElementById('new-skill-btn').addEventListener('click', createSkill);

function refreshAgentDropdown() {
  const cur = agentSelect.value;
  agentSelect.innerHTML = '<option value="">No agent</option>' +
    agents.map(a => `<option value="${a.id}"${a.id === cur ? ' selected' : ''}>${escHtml(a.name)}</option>`).join('');
}

function refreshSkillDropdown() {
  const sel = document.getElementById('skill-select');
  const cur = sel.value;
  sel.innerHTML = '<option value="">No skill</option>' +
    skills.map(s => `<option value="${s.id}">${escHtml(s.name)}</option>`).join('');
  sel.value = skills.some(s => s.id === cur) ? cur : '';
}

// ── Home ──────────────────────────────────────────────────────────────────────
function homeGreetingText() {
  const h = new Date().getHours();
  const part = h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening';
  return settings.userName ? `Good ${part}, ${settings.userName}` : `Good ${part}`;
}

let homeMode = 'chat';  // 'chat' | 'brain'
let homePick = null;    // { agentId, model } the user chose on Home this session

function initHomeBrainThread() {
  if (brainThread) return;
  brainThread = state.threads.find(t => t.name === '__brain__') || null;
  if (!brainThread) {
    const t = { id: uid(), name: '__brain__', model: '', agentId: null, systemPrompt: '', messages: [] };
    state.threads.push(t);
    brainThread = t;
    api('POST', '/api/threads', t).catch(() => {});
  }
}

function renderHomeLayout() {
  const section = document.getElementById('section-home');
  const hasBrainHistory = homeMode === 'brain' &&
    !!brainThread?.messages.some(m => m.role !== 'system');
  section.classList.toggle('home-active', hasBrainHistory);
  document.getElementById('home-compose-card').classList.toggle('is-brain', homeMode === 'brain');
  document.getElementById('home-agent-select').hidden   = homeMode === 'brain';
  document.getElementById('home-brain-controls').hidden = homeMode !== 'brain';
  document.getElementById('home-mode-toggle').classList.toggle('active', homeMode === 'brain');
  if (hasBrainHistory) renderHomeChat();
}

function toggleHomeMode() {
  homeMode = homeMode === 'chat' ? 'brain' : 'chat';
  if (homeMode === 'brain') initHomeBrainThread();
  renderHomeLayout();
}

function renderHomeRecent() {
  const recent = state.threads.filter(t => t.name !== '__brain__').slice(0, 3);
  homeRecent.innerHTML = recent.length
    ? recent.map(t => `<div class="recent-row" data-id="${t.id}"><span class="recent-name">${escHtml(t.name)}</span></div>`).join('')
    : '<p class="empty-state">No chats yet</p>';
  homeRecent.querySelectorAll('.recent-row').forEach(row => {
    row.addEventListener('click', () => {
      switchSection('chat');
      switchThread(row.dataset.id);
    });
  });
}

async function loadHomePipelineRuns() {
  const el = document.getElementById('home-pipeline-runs');
  if (!el) return;
  try {
    const runs = await api('GET', '/api/pipeline-runs/recent');
    el.innerHTML = runs.length
      ? runs.map(r => `
          <div class="recent-row" data-pipeline-id="${escHtml(r.pipelineId)}">
            <span class="recent-name">${escHtml(r.pipelineName || 'Pipeline')}</span>
            <span class="recent-sub">${escHtml(r.status)}</span>
          </div>`).join('')
      : '<p class="empty-state">No pipeline runs yet</p>';
    el.querySelectorAll('.recent-row').forEach(row => {
      row.addEventListener('click', () => {
        switchSection('pipelines');
        selectPipeline(row.dataset.pipelineId);
      });
    });
  } catch (e) {
    el.innerHTML = `<p class="empty-state">Could not load: ${escHtml(e.message)}</p>`;
  }
}

// Fill the Home model picker, preferring `preferred`. A preferred model that is
// not available right now (e.g. the default agent's Basalt model while Basalt
// is down) used to leave the picker blank, so Home sends went out with no model;
// fall back to one that is available instead.
function renderHomeModelOptions(preferred) {
  const pick = [preferred, homeModelSelect.value, defaultModelId(), state.model, models[0]]
    .find(id => id && models.includes(id)) || '';
  homeModelSelect.innerHTML = models.length
    ? modelOptionsHtml(pick)
    : `<option value="">${modelsUnreachable ? 'Could not reach Ollama or any engine' : 'No models found'}</option>`;
  homeModelSelect.value = pick;
  syncModelPickerEngine(homeModelSelect);
}

async function initHome() {
  homeGreeting.textContent = homeGreetingText();

  homeAgentSelect.innerHTML = '<option value="">No agent</option>' +
    agents.map(a => `<option value="${a.id}">${escHtml(a.name)}</option>`).join('');
  const capacity  = await currentCapacity();
  const defAgentId = pickDefaultAgentId(capacity);
  const defAgent  = defAgentId ? agents.find(a => a.id === defAgentId) : null;
  // initHome runs on every visit to Home: keep what the user picked this session
  // instead of snapping back to the defaults each time they come back.
  const keepPick = homePick && (!homePick.agentId || agents.some(a => a.id === homePick.agentId));
  if (keepPick) {
    homeAgentSelect.value = homePick.agentId;
    renderHomeModelOptions(homePick.model);
  } else {
    homeAgentSelect.value = defAgent ? defAgent.id : '';
    renderHomeModelOptions(defAgent ? pickModel(defAgent, capacity) : (defaultModelId() || state.model));
  }

  renderHomeRecent();
  renderHomeLayout();
  homeShowComposerOnPhone();
  // The pipeline-runs list loads async above the composer; re-anchor after it.
  loadHomePipelineRuns().then(homeShowComposerOnPhone);
}

// On phones Home is bottom-anchored (composer last, lists above). When the lists
// are taller than the screen the content now starts at the top and scrolls
// (see `safe flex-end` in style.css), so bring the composer into view.
function homeShowComposerOnPhone() {
  if (activeSection !== 'home' || !window.matchMedia('(max-width: 720px)').matches) return;
  if (document.getElementById('section-home').classList.contains('home-active')) return;
  const main = document.getElementById('home-main');
  main.scrollTop = main.scrollHeight;
}

// Rapid double-Enter on Home awaited createThread() twice and opened two
// threads; one send at a time.
let homeSending = false;
async function sendFromHome() {
  if (homeSending) return;
  homeSending = true;
  try { await sendFromHomeInner(); } finally { homeSending = false; }
}

async function sendFromHomeInner() {
  const raw = homeInput.value.trim();
  if (!raw && homeStaging.isEmpty()) return;

  const pipePrefixMatch = raw.match(/^[@/](pipe|pipeline)\b\s*/i);
  if (pipePrefixMatch) {
    const goal = raw.slice(pipePrefixMatch[0].length).trim();
    if (!goal) return;
    homeInput.value = '';
    homeInput.style.height = 'auto';
    await launchAdHocPipeline(goal);
    if (!homeStaging.isEmpty()) homeStaging.clear();
    return;
  }

  const brainPrefixMatch = raw.match(/^[@/]brain\b\s*/i);
  const text = brainPrefixMatch ? raw.slice(brainPrefixMatch[0].length) : raw;

  if ((homeMode === 'brain' || brainPrefixMatch) && text.toLowerCase() === '/clear') {
    homeInput.value = '';
    homeInput.style.height = 'auto';
    document.getElementById('home-clear-btn').click();
    return;
  }

  if ((homeMode === 'brain' || brainPrefixMatch) && text) {
    homeInput.value = '';
    homeInput.style.height = 'auto';
    if (brainPrefixMatch) initHomeBrainThread();
    await sendHomeBrainMessage(text);
    if (!homeStaging.isEmpty()) homeStaging.clear();
    return;
  }

  const agentId = homeAgentSelect.value || null;
  const model   = homeModelSelect.value;
  // Without a model the new thread would be created and then sit there unsent.
  if (!model) { flagMissingModel(homeModelSelect); return; }
  // A chat reply is still streaming: send() would refuse, leaving an empty new
  // thread behind. Keep the text in the Home box instead.
  if (isGenerating) return;

  await createThread();
  state.selectedAgentId = agentId;
  agentSelect.value     = agentId || '';
  modelSelect.value     = model;
  state.model           = model;
  save();

  switchSection('chat');
  userInput.value = text;
  if (!homeStaging.isEmpty()) {
    chatStaging.loadTransferred(homeStaging.getItemsForTransfer());
    homeStaging.clear();
  }
  send();

  homeInput.value = '';
  homeInput.style.height = 'auto';
}

// @pipe/@pipeline from Home: create a fresh dynamic pipeline snapshotting the
// current agent roster, run it immediately, and jump to its live turn feed.
// Each message is a one-off — rerunning/refining an existing ad hoc pipeline
// happens from the Pipelines list like any other pipeline, not by re-sending.
async function launchAdHocPipeline(goal) {
  const name = goal.length > 42 ? goal.slice(0, 42) + '…' : goal;
  const roster = agents.map(a => a.id);
  const r = await api('POST', '/api/pipelines', { name, goal, mode: 'dynamic', roster }).catch(() => null);
  if (!r?.id) { alert('Could not create the pipeline'); return; }
  const pipeline = await api('GET', `/api/pipelines/${r.id}`).catch(() => null);
  if (pipeline) {
    pipeline.workDir = await resolveDefaultWorkDir(r.id);
    await api('PUT', `/api/pipelines/${r.id}`, pipeline).catch(() => {});
  }
  await api('POST', `/api/pipelines/${r.id}/run`).catch(() => {});
  await loadPipelines();
  switchSection('pipelines');
  await selectPipeline(r.id);
}

homeSendBtn.addEventListener('click', sendFromHome);

homeInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendFromHome(); }
});

homeInput.addEventListener('input', () => {
  homeInput.style.height = 'auto';
  homeInput.style.height = Math.min(homeInput.scrollHeight, 160) + 'px';
});

homeAttachFileBtn.addEventListener('click', () => homeAttachFileInput.click());
homeAttachFileInput.addEventListener('change', async () => {
  await homeStaging.addFiles(homeAttachFileInput.files, { model: homeModelSelect.value });
  homeAttachFileInput.value = '';
});
bindPasteImages(homeInput, homeStaging, () => homeModelSelect.value);

document.getElementById('home-mode-toggle').addEventListener('click', toggleHomeMode);

document.getElementById('home-clear-btn').addEventListener('click', async () => {
  if (!brainThread || !confirm('Clear brain chat history?')) return;
  brainThread.messages = [];
  api('DELETE', `/api/threads/${brainThread.id}/messages`).catch(() => {});
  document.getElementById('section-home').classList.remove('home-active');
  renderHomeChat();
});

document.getElementById('home-auto-btn').addEventListener('click', () => {
  brainAutoAccept = !brainAutoAccept;
  const btn = document.getElementById('home-auto-btn');
  btn.classList.toggle('active', brainAutoAccept);
  btn.title = brainAutoAccept ? 'Auto-accept: ON — actions execute immediately' : 'Auto-accept actions (off)';
});

document.getElementById('home-abandon-btn').addEventListener('click', () => brainAbort?.abort());

document.getElementById('new-agent-btn').addEventListener('click', createAgent);

agentSelect.addEventListener('change', () => {
  const id = agentSelect.value;
  state.selectedAgentId = id || null;
  const agent = agents.find(a => a.id === id);
  if (agent) {
    // An agent whose model is offline (e.g. basalt::qwen4 while Basalt is down)
    // left the picker blank; show it as "(not available now)" instead.
    if (agent.model && !models.includes(agent.model)) modelSelect.innerHTML = modelOptionsHtml(agent.model);
    modelSelect.value  = agent.model;
    state.model        = agent.model;
    systemPrompt.value = agent.systemPrompt;
  }
  save();
});

// ── Tasks ─────────────────────────────────────────────────────────────────────
async function loadTasks() {
  try { tasks = await api('GET', '/api/tasks'); } catch (_) {}
  if (!Array.isArray(tasks)) tasks = [];
}

const SCHEDULE_DEFAULT = { type: 'manual', time: '09:00', day: 1, cron: '' };

function scheduleDescription(s) {
  if (!s || s.type === 'manual') return null;
  const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  if (s.type === 'daily')   return `Daily at ${s.time}`;
  if (s.type === 'weekly')  return `Every ${days[s.day] ?? 'Mon'} at ${s.time}`;
  if (s.type === 'monthly') return `Monthly on day ${s.monthDay} at ${s.time}`;
  if (s.type === 'custom')  return `Cron: ${s.cron}`;
  return null;
}

async function createTask() {
  const task = { id: uid(), name: 'New task', model: state.model || '', agentId: null, promptTemplate: '', schedule: { ...SCHEDULE_DEFAULT } };
  tasks.unshift(task);
  activeTaskId = task.id;
  await api('POST', '/api/tasks', task).catch(() => {});
  renderTaskList();
  renderTaskEditor(task);
}

async function deleteTask(id) {
  if (!confirm('Delete this task?')) return;
  tasks = tasks.filter(t => t.id !== id);
  if (activeTaskId === id) activeTaskId = tasks[0]?.id || null;
  api('DELETE', `/api/tasks/${id}`).catch(() => {});
  renderTaskList();
  renderTaskEditor(tasks.find(t => t.id === activeTaskId) || null);
}

function saveTaskFromForm(id) {
  const task = tasks.find(t => t.id === id);
  if (!task) return;
  task.name           = document.getElementById('task-name').value.trim() || 'Unnamed';
  task.model          = document.getElementById('task-model').value;
  task.agentId        = document.getElementById('task-agent').value || null;
  task.promptTemplate = document.getElementById('task-prompt').value;
  const schedType = document.querySelector('input[name="schedule-type"]:checked')?.value || 'manual';
  const timeByType = {
    daily:   document.getElementById('sched-daily-time')?.value,
    weekly:  document.getElementById('sched-weekly-time')?.value,
    monthly: document.getElementById('sched-monthly-time')?.value,
  };
  task.schedule = {
    type:     schedType,
    time:     timeByType[schedType] || '09:00',
    day:      parseInt(document.getElementById('sched-weekly-day')?.value ?? '1'),
    monthDay: parseInt(document.getElementById('sched-monthly-day')?.value ?? '1'),
    cron:     document.getElementById('sched-cron')?.value || '',
  };
  api('PUT', `/api/tasks/${id}`, task).catch(() => {});
  renderTaskList();
  const btn = document.getElementById('save-task-btn');
  if (btn) { btn.textContent = 'Saved!'; setTimeout(() => { btn.textContent = 'Save task'; }, 1500); }
}

function resolveTemplate(tpl) {
  const now = new Date();
  return tpl
    .replace(/\{\{date\}\}/gi, now.toLocaleDateString())
    .replace(/\{\{time\}\}/gi, now.toLocaleTimeString())
    .replace(/\{\{datetime\}\}/gi, now.toLocaleString());
}

async function runTask(id) {
  const task = tasks.find(t => t.id === id);
  if (!task || runningTaskId) return;

  const agent  = agents.find(a => a.id === task.agentId);
  const model  = agent ? pickModel(agent, await currentCapacity()) : (task.model || state.model);
  const prompt = resolveTemplate(task.promptTemplate);
  if (!prompt.trim()) return;

  runningTaskId = id;
  renderTaskList();

  const btn = document.getElementById('run-task-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Running…'; }

  const run = { id: uid(), startedAt: new Date().toISOString(), finishedAt: null, output: '', tokenCount: 0, error: null };

  const msgs = [];
  const taskSysParts = [settings.agentPrePrompt?.trim(), agent?.systemPrompt?.trim()].filter(Boolean);
  if (taskSysParts.length) msgs.push({ role: 'system', content: taskSysParts.join('\n\n') });
  msgs.push({ role: 'user', content: prompt });

  const opts = agent ? { temperature: agent.temperature, top_p: agent.topP, num_ctx: agent.contextLen } : {};

  const taskAbort = new AbortController();
  const timeoutMs = (settings.timeoutHours || 0) * 3_600_000;
  const timeoutId = timeoutMs > 0 ? setTimeout(() => taskAbort.abort(), timeoutMs) : null;

  try {
    const { content, error } = await runAgentTurn({
      messages: msgs,
      surface: 'chat',
      agentId: agent?.id,
      model,
      numCtx: opts.num_ctx,
      extraOptions: { temperature: opts.temperature, top_p: opts.top_p },
      think: agent && typeof agent.think === 'boolean' ? agent.think : undefined,
      signal: taskAbort.signal,
      onChunk(chunk) { run.output += chunk; },
      onClientTool: (name, params) => askUserClientTool(null, name, params),
    });
    if (error) throw new Error(error);
    run.output = content;
  } catch (err) {
    run.error = (err.name === 'AbortError' || err.message === 'cancelled') ? `Timed out after ${settings.timeoutHours}h` : err.message;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }

  run.finishedAt = new Date().toISOString();
  api('POST', `/api/tasks/${id}/runs`, run).catch(() => {});

  runningTaskId = null;
  renderTaskList();
  if (activeTaskId === id) renderTaskEditor(task);
}

function renderTaskList() {
  const list = document.getElementById('task-list');
  list.innerHTML = '';
  tasks.forEach(task => {
    const li = document.createElement('li');
    li.className = task.id === activeTaskId ? 'active' : '';
    if (task.id === runningTaskId) li.classList.add('running');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'item-name';
    nameSpan.textContent = task.name;

    const subSpan = document.createElement('span');
    subSpan.className = 'item-sub';
    const sched = scheduleDescription(task.schedule);
    subSpan.textContent = task.id === runningTaskId
      ? 'Running…'
      : sched
        ? sched + (task.runs?.length > 0 ? ` · ${new Date(task.runs[0].startedAt).toLocaleDateString()}` : '')
        : task.runs?.length > 0
          ? `Last: ${new Date(task.runs[0].startedAt).toLocaleDateString()}`
          : 'Never run';

    li.appendChild(nameSpan);
    li.appendChild(subSpan);
    li.addEventListener('click', () => {
      activeTaskId = task.id;
      renderTaskList();
      renderTaskEditor(task);
    });
    list.appendChild(li);
  });
}

async function renderTaskEditor(task) {
  const main = document.getElementById('tasks-main');
  if (!task) {
    main.innerHTML = '<p class="empty-state">Select a task or create a new one</p>';
    return;
  }

  let runs = [];
  try { runs = await api('GET', `/api/tasks/${task.id}/runs`); } catch (_) {}

  const runsHtml = runs.length === 0
    ? '<p class="empty-state small">No runs yet</p>'
    : runs.map(run => `
        <details class="run-entry ${run.error ? 'run-error' : 'run-success'}">
          <summary>
            <span>${run.error ? '✗' : '✓'} ${new Date(run.startedAt).toLocaleString()}</span>
            ${run.tokenCount ? `<span class="run-tokens">${run.tokenCount} tokens</span>` : ''}
          </summary>
          <div class="run-output">${escHtml(run.output || run.error || '')}</div>
        </details>`).join('');

  const s = task.schedule || SCHEDULE_DEFAULT;
  const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

  main.innerHTML = `
    <div class="editor-form">
      <div class="editor-field">
        <label>Name</label>
        <input type="text" id="task-name" value="${escHtml(task.name)}">
      </div>
      <div class="editor-field">
        <label>Agent <span class="label-hint">(optional — overrides model &amp; system prompt)</span></label>
        <select id="task-agent">
          <option value="">No agent</option>
          ${agents.map(a => `<option value="${a.id}"${a.id === task.agentId ? ' selected' : ''}>${escHtml(a.name)}</option>`).join('')}
        </select>
      </div>
      <div class="editor-field">
        <label>Model</label>
        <select id="task-model">
          ${modelOptionsHtml(task.model)}
        </select>
      </div>

      <div class="editor-field">
        <div class="field-header">
          <label for="task-prompt">Prompt template</label>
          <div class="var-chips">
            <button type="button" class="var-chip" data-var="{{date}}" title="Resolves to today's date">{{date}}</button>
            <button type="button" class="var-chip" data-var="{{time}}" title="Resolves to current time">{{time}}</button>
            <button type="button" class="var-chip" data-var="{{datetime}}" title="Resolves to date and time">{{datetime}}</button>
          </div>
        </div>
        <textarea id="task-prompt" rows="7" placeholder="Enter prompt...">${escHtml(task.promptTemplate)}</textarea>
      </div>

      <div class="editor-field">
        <label>Schedule</label>
        <div class="schedule-options">
          <label class="schedule-row">
            <input type="radio" name="schedule-type" value="manual" ${s.type === 'manual' ? 'checked' : ''}>
            <span>Manual only</span>
          </label>
          <label class="schedule-row">
            <input type="radio" name="schedule-type" value="daily" ${s.type === 'daily' ? 'checked' : ''}>
            <span>Every day at</span>
            <input type="time" id="sched-daily-time" value="${s.type === 'daily' ? s.time : '09:00'}" ${s.type !== 'daily' ? 'disabled' : ''}>
          </label>
          <label class="schedule-row">
            <input type="radio" name="schedule-type" value="weekly" ${s.type === 'weekly' ? 'checked' : ''}>
            <span>Every</span>
            <select id="sched-weekly-day" ${s.type !== 'weekly' ? 'disabled' : ''}>
              ${DAYS.map((d, i) => `<option value="${i}" ${s.day === i ? 'selected' : ''}>${d}</option>`).join('')}
            </select>
            <span>at</span>
            <input type="time" id="sched-weekly-time" value="${s.type === 'weekly' ? s.time : '09:00'}" ${s.type !== 'weekly' ? 'disabled' : ''}>
          </label>
          <label class="schedule-row">
            <input type="radio" name="schedule-type" value="monthly" ${s.type === 'monthly' ? 'checked' : ''}>
            <span>Every month on day</span>
            <input type="number" id="sched-monthly-day" min="1" max="31" value="${s.monthDay || 1}" style="width:56px" ${s.type !== 'monthly' ? 'disabled' : ''}>
            <span>at</span>
            <input type="time" id="sched-monthly-time" value="${s.type === 'monthly' ? s.time : '09:00'}" ${s.type !== 'monthly' ? 'disabled' : ''}>
          </label>
          <label class="schedule-row">
            <input type="radio" name="schedule-type" value="custom" ${s.type === 'custom' ? 'checked' : ''}>
            <span>Custom cron</span>
            <input type="text" id="sched-cron" value="${escHtml(s.cron)}" placeholder="0 9 * * 1" ${s.type !== 'custom' ? 'disabled' : ''}>
          </label>
        </div>
        <p class="field-note">Auto-run requires a backend runner — manual "Run now" always works</p>
      </div>

      <div class="editor-actions">
        <button id="delete-task-btn" class="btn-danger">Delete</button>
        <button id="save-task-btn">Save task</button>
        <button id="run-task-btn" class="btn-primary"${runningTaskId ? ' disabled' : ''}>▶ Run now</button>
      </div>
    </div>
    <div class="run-log">
      <h3>Run log</h3>
      ${runsHtml}
    </div>`;

  document.getElementById('save-task-btn').addEventListener('click', () => saveTaskFromForm(task.id));
  document.getElementById('delete-task-btn').addEventListener('click', () => deleteTask(task.id));
  document.getElementById('run-task-btn').addEventListener('click', () => {
    saveTaskFromForm(task.id);
    runTask(task.id);
  });

  // Enable/disable sub-inputs when schedule type changes
  document.querySelectorAll('input[name="schedule-type"]').forEach(radio => {
    radio.addEventListener('change', () => {
      const t = radio.value;
      const map = {
        'sched-daily-time':    t === 'daily',
        'sched-weekly-day':    t === 'weekly',
        'sched-weekly-time':   t === 'weekly',
        'sched-monthly-day':   t === 'monthly',
        'sched-monthly-time':  t === 'monthly',
        'sched-cron':          t === 'custom',
      };
      Object.entries(map).forEach(([id, enabled]) => {
        const el = document.getElementById(id);
        if (el) el.disabled = !enabled;
      });
    });
  });

  // Insert template variable at cursor
  document.querySelectorAll('.var-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const variable = chip.dataset.var;
      const ta = document.getElementById('task-prompt');
      const start = ta.selectionStart;
      const end   = ta.selectionEnd;
      ta.value = ta.value.slice(0, start) + variable + ta.value.slice(end);
      ta.selectionStart = ta.selectionEnd = start + variable.length;
      ta.focus();
    });
  });
}

document.getElementById('new-task-btn').addEventListener('click', createTask);

// ── Chat — persistence ────────────────────────────────────────────────────────
function save() {
  const thread = activeThread();
  if (!thread || thread.temporary) return;
  api('PUT', `/api/threads/${thread.id}`, {
    name: thread.name, model: state.model,
    agentId: state.selectedAgentId,
    systemPrompt: systemPrompt.value,
  }).catch(() => {});
}

async function load() {
  try {
    const threads = await api('GET', '/api/threads');
    state.threads = threads;
  } catch (_) {}
  if (!Array.isArray(state.threads)) state.threads = [];
  if (state.threads.length && !state.activeId) state.activeId = state.threads[0].id;
}

// ── Chat — models ─────────────────────────────────────────────────────────────
// Polled every MODELS_POLL_MS to match resolveOllama()'s 20s host cache, so
// the dropdown catches an "auto" host coming online/offline after page load
// without needing a manual reload.
const MODELS_POLL_MS = 20000;
let modelsUnreachable = false;
// id -> {engine: 'Basalt' | 'Ollama' | ..., engineId, name, params: '35B, 3B active' | '8B' | ''}
let modelInfo = {};

// "8.0B" -> "8B", "271.00M" -> "271M": Ollama's parameter_size, tidied.
function tidyParams(p) {
  const m = /^([\d.]+)\s*([BMK])$/i.exec((p || '').trim());
  return m ? `${parseFloat(m[1])}${m[2].toUpperCase()}` : (p || '');
}
// The default model: Settings > Chat defaults > Default model if it is available,
// else the first model on a GPU engine (Basalt), else nothing (callers fall back).
function defaultModelId() {
  const pref = settings.homeModel || '';
  if (pref && models.includes(pref)) return pref;
  return models.find(id => modelEngine(id) !== 'Ollama') || '';
}
function modelEngine(id) {
  if (modelInfo[id]?.engine) return modelInfo[id].engine;
  if (!id || !id.includes('::')) return 'Ollama';
  const eid = id.split('::')[0];
  const e = (settings.engines || []).find(x =>
    (x.id || x.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') === eid);
  return e?.name || eid;
}
function modelLabel(id) {
  const info = modelInfo[id];
  if (!info) return id;
  return `${info.engine} · ${info.name}${info.params ? ` — ${info.params}` : ''}`;
}
// <option>s grouped by engine (GPU engines first), each labelled with its engine
// and size, so the closed picker says where the model runs too. A selected id the
// engines don't list right now is kept as its own option instead of being lost.
function modelOptionsHtml(selected, list = models) {
  const groups = new Map();
  for (const id of list) {
    const eng = modelEngine(id);
    if (!groups.has(eng)) groups.set(eng, []);
    groups.get(eng).push(id);
  }
  const order = [...groups.keys()].sort((a, b) => (a === 'Ollama') - (b === 'Ollama') || a.localeCompare(b));
  const opt = id => `<option value="${escHtml(id)}"${id === selected ? ' selected' : ''}>${escHtml(modelLabel(id))}</option>`;
  let html = order.map(eng => {
    const heading = eng === 'Ollama' ? 'Ollama' : `${eng} (GPU engine)`;
    return `<optgroup label="${escHtml(heading)}">${groups.get(eng).map(opt).join('')}</optgroup>`;
  }).join('');
  if (selected && !list.includes(selected)) {
    html = `<option value="${escHtml(selected)}" selected>${escHtml(selected)} (not available now)</option>` + html;
  }
  return html;
}
// HTML badges for places that show a model as text.
function modelBadgesHtml(id) {
  if (!id) return '—';
  const eng = modelEngine(id);
  const info = modelInfo[id];
  const name = info ? info.name : id.split('::').pop();
  return `<span class="engine-badge engine-${escHtml(eng.toLowerCase())}">${escHtml(eng)}</span>` +
    `<span class="model-name">${escHtml(name)}</span>` +
    (info?.params ? `<span class="param-badge">${escHtml(info.params)}</span>` : '');
}
// Colour a picker by the engine of its selected model.
function syncModelPickerEngine(sel) {
  if (!sel) return;
  const eng = sel.value ? modelEngine(sel.value).toLowerCase() : '';
  sel.dataset.engine = eng;
}

async function fetchModels() {
  // Each source on its own: Ollama being down must not hide Basalt's models.
  const fetched = [], info = {};
  let reached = false;
  try {
    const eng = await api('GET', '/api/engines/models');
    for (const m of eng.models || []) {
      fetched.push(m.id);
      info[m.id] = { engine: m.engine, engineId: m.engine_id, name: m.model, params: m.params_label || '' };
    }
    reached = reached || (eng.models || []).length > 0;
  } catch (_) {}
  try {
    const res  = await fetch(`${await resolveOllama()}/api/tags`);
    const data = await res.json();
    for (const m of data.models || []) {
      fetched.push(m.name);
      info[m.name] = { engine: 'Ollama', engineId: 'ollama', name: m.name,
                       params: tidyParams(m.details?.parameter_size), quant: m.details?.quantization_level || '' };
    }
    reached = true;
  } catch (_) {}
  modelInfo = info;
  if (!reached) {
    if (!modelsUnreachable) {
      modelsUnreachable = true;
      models = [];
      modelSelect.innerHTML = '<option value="">Could not reach Ollama or any engine</option>';
      renderHomeModelOptions('');
    }
    return;
  }
  const changed = modelsUnreachable ||
    fetched.length !== models.length || fetched.some((n, i) => n !== models[i]);
  models = fetched;
  modelsUnreachable = false;
  // Only touch the DOM when the list actually changed — an unchanged poll
  // must never disturb whatever the user currently has selected.
  if (changed) {
    if (!models.includes(state.model)) state.model = defaultModelId() || models[0] || '';
    modelSelect.innerHTML = models.length ? modelOptionsHtml(state.model) : '<option value="">No models found</option>';
    modelSelect.value = state.model;
    // Home copied the list once; keep it in step (keeping its selection when possible).
    renderHomeModelOptions(homeModelSelect.value);
  }
  syncModelPickerEngine(modelSelect);
  syncModelPickerEngine(homeModelSelect);
}
function startModelsPolling() {
  setInterval(fetchModels, MODELS_POLL_MS);
}

// ── Chat — threads ────────────────────────────────────────────────────────────
function activeThread() {
  return state.threads.find(t => t.id === state.activeId) || null;
}

async function createThread(temporary = false) {
  const capacity = await currentCapacity();
  const agentId = pickDefaultAgentId(capacity) || null;
  const agent   = agentId ? agents.find(a => a.id === agentId) : null;
  const model   = agent ? pickModel(agent, capacity) : state.model;
  const t = { id: uid(), name: temporary ? 'Temporary chat' : 'New chat', model, agentId, systemPrompt: '', messages: [], temporary };
  state.threads.unshift(t);
  state.activeId        = t.id;
  state.selectedAgentId = agentId;
  state.model           = model;
  agentSelect.value     = agentId || '';
  modelSelect.value     = model;
  systemPrompt.value    = '';
  // Temporary threads never touch the server at all — nothing to persist,
  // nothing to clean up, and they vanish on their own on next page load
  // since load() only ever populates state.threads from GET /api/threads.
  if (!temporary) await api('POST', '/api/threads', t).catch(() => {});
  closeMobileSidebarDrawers();
  renderSidebar();
  renderChat();
}

function switchThread(id) {
  // On phones the thread list is a drawer over the chat: picking a thread used
  // to leave it open on top of the conversation you just chose.
  closeMobileSidebarDrawers();
  state.activeId = id;
  const t = activeThread();
  if (t?.systemPrompt !== undefined) systemPrompt.value = t.systemPrompt || '';
  renderSidebar();
  renderChat();
}

async function deleteThread(id) {
  discardLiveTurnFor(id);
  const wasTemporary = state.threads.find(t => t.id === id)?.temporary;
  state.threads = state.threads.filter(t => t.id !== id);
  if (state.activeId === id) state.activeId = state.threads[0]?.id || null;
  if (!wasTemporary) api('DELETE', `/api/threads/${id}`).catch(() => {});
  if (state.threads.length === 0) createThread();
  else { renderSidebar(); renderChat(); }
}

const TEMP_BADGE = '<span class="temp-badge">TEMP</span> ';

function renderSidebar() {
  const active = activeThread();
  threadSwitcherName.innerHTML = (active?.temporary ? TEMP_BADGE : '') + escHtml(active?.name || 'New chat');
  threadList.innerHTML = '';
  state.threads.filter(t => t.name !== '__brain__').forEach(t => {
    const li  = document.createElement('li');
    li.className  = t.id === state.activeId ? 'active' : '';
    li.title      = t.temporary ? `${t.name} — not saved` : t.name;
    li.innerHTML  = (t.temporary ? TEMP_BADGE : '') + escHtml(t.name);

    const del = document.createElement('button');
    del.className   = 'thread-delete';
    del.textContent = '×';
    del.title       = 'Delete';
    del.addEventListener('click', e => { e.stopPropagation(); deleteThread(t.id); });

    li.appendChild(del);
    li.addEventListener('click', () => switchThread(t.id));
    threadList.appendChild(li);
  });
}

// ── Chat — stick-to-bottom scrolling ──────────────────────────────────────────
// While a reply streams, follow it only if the user is at the bottom. If they
// scrolled up to read, leave them there and offer a "↓ New output" pill.
let chatPinned  = true;
let chatNewPill = null;
let liveChatTurn = null;   // { threadId, el } — the reply streaming right now, if any
chatWindow.addEventListener('scroll', () => {
  chatPinned = chatWindow.scrollHeight - chatWindow.scrollTop - chatWindow.clientHeight < 60;
  if (chatPinned) hideChatNewPill();
});
function hideChatNewPill() {
  chatNewPill?.remove();
  chatNewPill = null;
}
function chatScrollToBottom() {
  chatPinned = true;
  hideChatNewPill();
  chatWindow.scrollTop = chatWindow.scrollHeight;
}
function chatAutoScroll() {
  if (chatPinned) { chatWindow.scrollTop = chatWindow.scrollHeight; return; }
  if (chatNewPill) return;
  chatNewPill = document.createElement('button');
  chatNewPill.type = 'button';
  chatNewPill.className = 'log-new-pill chat-new-pill';
  chatNewPill.textContent = '↓ New output';
  chatNewPill.addEventListener('click', chatScrollToBottom);
  document.getElementById('composer-wrap').appendChild(chatNewPill);
}

// ── Chat — rendering ──────────────────────────────────────────────────────────
function renderChat() {
  chatWindow.innerHTML = '';
  const t = activeThread();
  if (!t) { hideChatNewPill(); return; }
  t.messages.filter(m => m.role !== 'system').forEach(m => {
    addBubble(m.role, m.content, m.meta, m.thinking, m.images);
  });
  // Back on a thread whose reply is still streaming: show the live turn again.
  if (liveChatTurn?.threadId === t.id) chatWindow.appendChild(liveChatTurn.el);
  chatScrollToBottom();
}

// Status a turn ended with (stopped / failed). Kept on the message's meta, not in
// its content, so it survives re-renders (thread switches) without being sent
// back to the model as part of the conversation. The error text is escaped:
// applyMarkdown does not sanitise.
function turnStatusMarkdown(response, meta) {
  let s = meta?.stopped ? '\n\n*(stopped)*' : '';
  if (meta?.error) s += `${response || s ? '\n\n' : ''}**Error:** ${escHtml(meta.error)}`;
  return s;
}

function addBubble(role, content, meta = null, thinking = null, images = null) {
  const wrap   = document.createElement('div');
  wrap.className = `message ${role}`;

  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (role === 'assistant') {
    if (thinking && settings.showThinking) bubble.appendChild(buildThinkingBlock(thinking, true));
    const rd = document.createElement('div');
    rd.className = 'response-content';
    applyMarkdown(rd, (content || '') + turnStatusMarkdown(content, meta));
    bubble.appendChild(rd);
  } else {
    bubble.textContent = content;
  }

  if (role === 'user') renderImageThumbnails(bubble, images);

  wrap.appendChild(bubble);
  wrap.appendChild(buildMeta(role, content, meta));
  if (role === 'assistant') wrap.appendChild(buildBrandMark());
  chatWindow.appendChild(wrap);
  chatWindow.scrollTop = chatWindow.scrollHeight;
  return bubble;
}

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy') ? resolve() : reject(new Error('execCommand copy failed'));
    } catch (err) {
      reject(err);
    } finally {
      document.body.removeChild(ta);
    }
  });
}

const ICON_COPY  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const ICON_CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
const ICON_SPEAK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>';
const ICON_MORE  = '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';

function buildMeta(role, content, meta) {
  const row = document.createElement('div');
  row.className = 'message-meta';

  if (role === 'assistant') {
    const copyBtn = document.createElement('button');
    copyBtn.className = 'icon-btn copy-btn';
    copyBtn.title      = 'Copy';
    copyBtn.innerHTML  = ICON_COPY;
    copyBtn.addEventListener('click', () => {
      copyText(content).then(() => {
        copyBtn.innerHTML = ICON_CHECK;
        setTimeout(() => { copyBtn.innerHTML = ICON_COPY; }, 1500);
      }).catch(() => {});
    });
    row.appendChild(copyBtn);

    const speakBtn = document.createElement('button');
    speakBtn.className = 'icon-btn placeholder';
    speakBtn.title      = 'Read aloud — coming soon';
    speakBtn.innerHTML  = ICON_SPEAK;
    row.appendChild(speakBtn);

    const moreBtn = document.createElement('button');
    moreBtn.className = 'icon-btn placeholder';
    moreBtn.title      = 'More — coming soon';
    moreBtn.innerHTML  = ICON_MORE;
    row.appendChild(moreBtn);

    if (meta && settings.showTokenStats) {
      const span  = document.createElement('span');
      span.className = 'msg-stats';
      const parts = [];
      if (meta.eval_count)    parts.push(`${meta.eval_count} tokens`);
      if (meta.elapsed != null) parts.push(`${(meta.elapsed / 1000).toFixed(1)}s`);
      if (meta.eval_count && meta.eval_duration) {
        parts.push(`${Math.round(meta.eval_count / (meta.eval_duration / 1e9))} t/s`);
      }
      span.textContent = parts.join(' · ');
      row.appendChild(span);
    }
  }
  return row;
}

function buildBrandMark() {
  const mark = document.createElement('div');
  mark.className = 'brand-mark';
  mark.innerHTML = '<img src="/favicon/favicon.ico" alt="">';
  return mark;
}

function applyMarkdown(el, text) {
  el.innerHTML = marked.parse(text);
  el.querySelectorAll('pre code').forEach(block => Prism.highlightElement(block));
}

function parseRaw(raw) {
  const m = raw.match(/^<think>([\s\S]*?)<\/think>([\s\S]*)$/);
  if (m) return { thinking: m[1].trim(), response: m[2].trimStart() };
  if (raw.startsWith('<think>')) return { thinking: raw.slice(7), response: '' };
  return { thinking: null, response: raw };
}

const CHAT_THINKING_PHRASES = ['Thinking', 'Working on it', 'Reasoning'];

function chatThinkingIndicatorHTML() {
  return `<span class="code-thinking"><span class="code-thinking-label">${CHAT_THINKING_PHRASES[0]}</span><span class="code-thinking-dots"></span></span>`;
}

function startChatThinking(el) {
  let idx = 0;
  el.innerHTML = chatThinkingIndicatorHTML();
  return setInterval(() => {
    idx = (idx + 1) % CHAT_THINKING_PHRASES.length;
    const label = el.querySelector('.code-thinking-label');
    if (label) label.textContent = CHAT_THINKING_PHRASES[idx];
  }, 1400);
}

function buildThinkingBlock(text, collapsed = false) {
  const details  = document.createElement('details');
  details.className = 'thinking-block';
  const summary  = document.createElement('summary');
  summary.textContent = collapsed ? 'Reasoning' : 'Thinking…';
  const body     = document.createElement('div');
  body.className = 'thinking-content';
  body.textContent = text;
  details.appendChild(summary);
  details.appendChild(body);
  return details;
}

function updateStreamBubble(bubble, responseDiv, raw) {
  const parsed = parseRaw(raw);
  if (parsed.thinking !== null) {
    let tb = bubble.querySelector('.thinking-block');
    if (!tb && settings.showThinking) {
      tb = buildThinkingBlock('', false);
      bubble.insertBefore(tb, responseDiv);
    }
    if (tb) tb.querySelector('.thinking-content').textContent = parsed.thinking;
  }
  responseDiv.textContent = parsed.response || '';
}

// ── Tool system ───────────────────────────────────────────────────────────────

async function askUserClientTool(targetWindow, name, params) {
  if (name !== 'ask_user') return `Error: unknown tool: ${name}`;
  if (!targetWindow) {
    return 'No interactive surface available to ask the user in this context; proceed using your best judgement.';
  }
  return await new Promise(resolve => {
    renderAskUserCard(targetWindow, params, answer => resolve(answer));
  });
}

function buildToolBlock(name, args) {
  const details = document.createElement('details');
  details.className = 'tool-block';

  const summary = document.createElement('summary');
  summary.innerHTML =
    '<svg class="tool-block-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>' +
    `<span class="tool-block-name">${escHtml(name)}</span>` +
    '<span class="tool-block-status">Running…</span>';

  const content = document.createElement('div');
  content.className = 'tool-block-content';
  content.innerHTML = `<div class="tool-block-section-label">Arguments</div><pre class="tool-block-pre">${escHtml(JSON.stringify(args ?? {}))}</pre>`;

  details.appendChild(summary);
  details.appendChild(content);
  return { el: details, statusEl: summary.querySelector('.tool-block-status'), contentEl: content };
}

function finishToolBlock(block, result) {
  if (!block) return;
  const text   = String(result);
  // Every tool result string that represents a failure is prefixed with "Error:" — key off
  // that so a failed tool call is visibly distinct from a successful one even when the
  // model's own follow-up text doesn't correctly acknowledge the failure.
  const failed = /^Error:/.test(text);
  block.statusEl.textContent = failed ? 'Error' : 'Done';
  block.statusEl.classList.add(failed ? 'error' : 'done');
  block.el.classList.add(failed ? 'has-error' : 'has-done');
  if (failed) block.el.open = true;
  const truncated = text.length > 1000 ? text.slice(0, 1000) + '\n…' : text;
  block.contentEl.insertAdjacentHTML('beforeend',
    `<div class="tool-block-section-label">Result</div><pre class="tool-block-pre">${escHtml(truncated)}</pre>`);
}

function renderToolCallBubble(chatWin, toolCalls) {
  const wrap = document.createElement('div');
  wrap.className = 'message tool-block-msg';
  wrap._blocks = toolCalls.map(tc => buildToolBlock(tc.function.name, tc.function.arguments ?? tc.function.parameters ?? {}));
  wrap._blocks.forEach(b => wrap.appendChild(b.el));
  chatWin.appendChild(wrap);
  chatWin.scrollTop = chatWin.scrollHeight;
  return wrap;
}

function renderToolResultBubble(toolWrap, index, result) {
  finishToolBlock(toolWrap?._blocks?.[index], result);
}

// ── Chat — send / stream ──────────────────────────────────────────────────────
// Send with no model used to do nothing at all; point at the picker instead.
function flagMissingModel(select) {
  if (!select) return;
  select.classList.remove('needs-attention');
  void select.offsetWidth;            // restart the animation on repeat presses
  select.classList.add('needs-attention');
  select.title = models.length ? 'Pick a model to send' : 'No models available — check Ollama / engines';
  select.focus();
}

// Enter still reaches send() while a reply streams (only the button is
// disabled), and a fast double-Enter got past sendTurn's awaits before
// isGenerating was set — both started a second, interleaved turn. sendTurn
// takes the lock early; this wrapper guarantees it is released even if
// anything in the turn throws, so the composer can never stay locked.
async function send() {
  if (isGenerating) return;
  try {
    await sendTurn();
  } catch (err) {
    console.error('send failed', err);
  } finally {
    liveChatTurn      = null;
    isGenerating      = false;
    abortController   = null;
    sendBtn.disabled  = false;
    abandonBtn.hidden = true;
  }
}

async function sendTurn() {
  const text = userInput.value.trim();
  if (!text && chatStaging.isEmpty()) return;

  if (text.toLowerCase() === '/clear') {
    userInput.value = '';
    userInput.style.height = 'auto';
    clearBtn.click();
    return;
  }

  if (!state.model) { flagMissingModel(modelSelect); return; }

  const thread = activeThread();
  if (!thread) return;
  isGenerating = true;
  sendBtn.disabled = true;
  hideSkillSuggestion();
  dismissedSkillIds.clear();

  const isFirstMsg = !thread.messages.some(m => m.role === 'user');
  if (isFirstMsg) {
    thread.name = text ? (text.length > 42 ? text.slice(0, 42) + '…' : text) : '(attachment)';
    renderSidebar();
  }

  const sysText = systemPrompt.value.trim();
  const agent   = state.selectedAgentId ? agents.find(a => a.id === state.selectedAgentId) : null;
  const options = agent ? { temperature: agent.temperature, top_p: agent.topP, num_ctx: agent.contextLen } : {};


  const apiMessages = [];
  let workspaceRoot = '';
  try { workspaceRoot = (await api('GET', '/api/code-session'))?.root_path || ''; } catch (_) {}
  const pinnedSkillId = document.getElementById('skill-select').value;
  const pinnedSkill = pinnedSkillId ? skills.find(s => s.id === pinnedSkillId) : null;
  const sysParts = [
    settings.chatPrePrompt?.trim(),
    agent ? settings.agentPrePrompt?.trim() : '',
    sysText,
    workspaceRoot ? `WORKSPACE ROOT: ${workspaceRoot} — every file path MUST start with this prefix.` : '',
    pinnedSkill ? pinnedSkill.instructions : '',
  ].filter(Boolean);
  if (sysParts.length) apiMessages.push({ role: 'system', content: sysParts.join('\n\n') });
  const stagedImages   = chatStaging.getImages();
  const stagedFileText = chatStaging.getFileText();
  const sendContent    = stagedFileText ? `${text}\n\n${stagedFileText}` : text;

  apiMessages.push(...thread.messages.filter(m => m.role !== 'system'));
  apiMessages.push({ role: 'user', content: sendContent, ...(stagedImages.length ? { images: stagedImages } : {}) });

  const userMsgId = uid();
  thread.messages.push({ id: userMsgId, role: 'user', content: sendContent, images: stagedImages });
  if (!thread.temporary) {
    api('POST', `/api/threads/${thread.id}/messages`, { id: userMsgId, role: 'user', content: sendContent, images: stagedImages }).catch(() => {});
    if (isFirstMsg) save(); // persist updated thread name
  }

  userInput.value = '';
  userInput.style.height = 'auto';
  isGenerating      = true;
  sendBtn.disabled  = true;
  abandonBtn.hidden = false;

  addBubble('user', sendContent, null, null, stagedImages);
  chatStaging.clear();

  const wrap = document.createElement('div');
  wrap.className = 'message assistant';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  const responseDiv = document.createElement('div');
  responseDiv.className = 'response-content';
  bubble.appendChild(responseDiv);
  let thinkingTimer = startChatThinking(responseDiv);
  wrap.appendChild(bubble);
  // Everything this turn draws (reply, tool calls, ask_user cards) lives in one
  // container tied to its thread, so switching threads mid-stream neither loses
  // the live reply nor leaks it into the other thread: renderChat re-attaches it.
  const turnEl = document.createElement('div');
  turnEl.className = 'chat-turn';
  turnEl.appendChild(wrap);
  chatWindow.appendChild(turnEl);
  const turn = liveChatTurn = { threadId: thread.id, el: turnEl, discarded: false };
  const turnShown = () => turnEl.isConnected && activeSection === 'chat';
  chatScrollToBottom();  // the user just sent: always follow their own message

  abortController = new AbortController();
  const timeoutMs = (settings.timeoutHours || 0) * 3_600_000;
  const timeoutId = timeoutMs > 0 ? setTimeout(() => abortController.abort(), timeoutMs) : null;
  const t0 = Date.now();
  let full           = '';
  let streamThinking = '';
  let doneMeta       = null;
  let stopped        = false;
  let failure        = '';

  const sendModel = (agent && agent.fallbackModel) ? pickModel(agent, await currentCapacity()) : state.model;

  let toolWrap = null;
  let toolIdx  = 0;
  try {
    const { content, error } = await runAgentTurn({
      messages: apiMessages,
      surface: 'chat',
      agentId: agent?.id,
      model: sendModel,
      numCtx: options.num_ctx,
      extraOptions: { temperature: options.temperature, top_p: options.top_p },
      think: agent && typeof agent.think === 'boolean' ? agent.think : undefined,
      signal: abortController.signal,
      onChunk(chunk) {
        if (thinkingTimer) { clearInterval(thinkingTimer); thinkingTimer = null; }
        full += chunk;
        if (streamThinking) responseDiv.textContent = full;
        else updateStreamBubble(bubble, responseDiv, full);
        if (turnShown()) chatAutoScroll();
      },
      onThinking(chunk) {
        if (thinkingTimer) { clearInterval(thinkingTimer); thinkingTimer = null; }
        streamThinking += chunk;
        if (settings.showThinking) {
          let tb = bubble.querySelector('.thinking-block');
          if (!tb) {
            tb = buildThinkingBlock('', false);
            bubble.insertBefore(tb, responseDiv);
          }
          tb.querySelector('.thinking-content').textContent = streamThinking;
          responseDiv.textContent = '';
        }
        if (turnShown()) chatAutoScroll();
      },
      onToolEvent(ev) {
        if (ev.phase === 'batch_started') {
          toolWrap = renderToolCallBubble(turnEl, ev.calls.map(c => ({ function: { name: c.tool, arguments: c.args } })));
          toolIdx = 0;
          if (turnShown()) chatAutoScroll();
        } else {
          renderToolResultBubble(toolWrap, toolIdx++, ev.result);
          full = ''; streamThinking = ''; doneMeta = null;
          thinkingTimer = startChatThinking(responseDiv);
        }
      },
      onClientTool: async (name, params) => {
        const answer = askUserClientTool(turnEl, name, params);
        if (turnShown()) chatAutoScroll();
        return answer;
      },
    });
    if (error) throw new Error(error);
    full = content;
    doneMeta = { elapsed: Date.now() - t0 };
  } catch (err) {
    if (err.name === 'AbortError' || err.message === 'cancelled') stopped = true;
    else failure = err.message || String(err);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (thinkingTimer) { clearInterval(thinkingTimer); thinkingTimer = null; }
  }

  const parsed = streamThinking
    ? { thinking: streamThinking, response: full }
    : parseRaw(full);

  const tb = bubble.querySelector('.thinking-block');
  if (tb) {
    tb.open = false;
    tb.querySelector('summary').textContent = 'Reasoning';
    tb.querySelector('.thinking-content').textContent = parsed.thinking || '';
  }

  // The error used to be written into the bubble and then wiped by the
  // applyMarkdown below, so a failed turn showed an empty reply.
  const turnMeta = (stopped || failure)
    ? { ...(doneMeta || {}), ...(stopped ? { stopped: true } : {}), ...(failure ? { error: failure } : {}) }
    : doneMeta;
  applyMarkdown(responseDiv, (parsed.response || '') + turnStatusMarkdown(parsed.response, turnMeta));
  wrap.appendChild(buildMeta('assistant', parsed.response || '', turnMeta));
  wrap.appendChild(buildBrandMark());

  const asstMsg = { id: uid(), role: 'assistant', content: parsed.response || '', thinking: parsed.thinking, meta: turnMeta };
  // The thread was cleared or deleted while this reply streamed: drop the reply
  // instead of attaching it, question-less, to the emptied thread (and its
  // server copy, and every later request's history).
  if (turn.discarded) turnEl.remove();
  else thread.messages.push(asstMsg);
  // From here the thread re-renders from its messages; the live turn is done.
  if (liveChatTurn === turn) liveChatTurn = null;
  if (!thread.temporary && !turn.discarded) {
    api('POST', `/api/threads/${thread.id}/messages`, {
      id: asstMsg.id, role: 'assistant', content: asstMsg.content,
      thinking: asstMsg.thinking,
      tokens: doneMeta?.eval_count, evalDuration: doneMeta?.eval_duration,
    }).catch(() => {});
  }

  isGenerating      = false;
  abortController   = null;
  sendBtn.disabled  = false;
  abandonBtn.hidden = true;
  // Only reclaim focus if this thread is on screen and the user isn't busy with
  // another control (or another thread/section) — never yank focus or pop a
  // mobile keyboard for a reply they aren't looking at.
  const focusIdle = !document.activeElement || document.activeElement === document.body ||
                    document.activeElement === sendBtn || document.activeElement === abandonBtn;
  if (turnShown() && focusIdle) userInput.focus();
  if (turnShown()) chatAutoScroll();
}

// ── Chat — events ─────────────────────────────────────────────────────────────
newChatBtn.addEventListener('click', () => createThread(false));
newTempChatBtn.addEventListener('click', () => createThread(true));

function bindMobileSidebarToggle(toggleBtn, sidebarEl, backdropEl, isMobile = () => true) {
  toggleBtn.addEventListener('click', () => {
    if (!isMobile()) return;
    sidebarEl.classList.toggle('mobile-open');
    backdropEl.classList.toggle('open');
  });
  backdropEl.addEventListener('click', () => {
    sidebarEl.classList.remove('mobile-open');
    backdropEl.classList.remove('open');
  });
}

// One button, two layouts: collapse the column on desktop, open the drawer on
// phones. Toggling both on every click left a stale state that showed up after
// crossing the 720px breakpoint (e.g. a drawer popping open on rotate).
const chatLayoutIsMobile = window.matchMedia('(max-width: 720px)');
sidebarToggleBtn.addEventListener('click', () => {
  if (!chatLayoutIsMobile.matches) chatSidebar.classList.toggle('collapsed');
});
bindMobileSidebarToggle(sidebarToggleBtn, chatSidebar, document.getElementById('sidebar-mobile-backdrop'),
                        () => chatLayoutIsMobile.matches);

bindMobileSidebarToggle(
  document.getElementById('models-sidebar-toggle-btn'),
  document.getElementById('models-sidebar'),
  document.getElementById('models-sidebar-backdrop'),
);
bindMobileSidebarToggle(
  document.getElementById('pipe-sidebar-toggle-btn'),
  document.getElementById('pipe-sidebar'),
  document.getElementById('pipe-sidebar-backdrop'),
);

attachFileBtn.addEventListener('click', () => attachFileInput.click());
attachFileInput.addEventListener('change', async () => {
  await chatStaging.addFiles(attachFileInput.files, { model: state.model });
  attachFileInput.value = '';
});
bindPasteImages(userInput, chatStaging, () => state.model);

changeWorkfolderBtn.addEventListener('click', async () => {
  const { openFolderPicker } = await import('./code/editor.js');
  const { RealFileProvider } = await import('./code/providers.js');
  let currentRoot = '';
  try { currentRoot = (await api('GET', '/api/code-session'))?.root_path || ''; } catch (_) {}
  await openFolderPicker(new RealFileProvider(), currentRoot, async path => {
    await api('PUT', '/api/code-session', { rootPath: path }); // throws on failure — picker shows it inline
  });
});

function closeToolbarMenus() {
  // Hand focus back to the switcher if it was inside the menu being closed.
  const focusWasInMenu = threadSwitcherMenu.contains(document.activeElement);
  threadSwitcherMenu.hidden = true;
  toolbarMoreMenu.hidden    = true;
  threadSwitcherBtn.setAttribute('aria-expanded', 'false');
  if (focusWasInMenu) threadSwitcherBtn.focus();
}

threadSwitcherBtn.addEventListener('click', e => {
  e.stopPropagation();
  const opening = threadSwitcherMenu.hidden;
  closeToolbarMenus();
  if (!opening) return;

  threadSwitcherMenu.innerHTML = '';
  // Items are keyboard-reachable menu items (see the keydown handler below).
  const addItem = (html, className, onPick) => {
    const li = document.createElement('li');
    li.innerHTML = html;
    li.className = className;
    li.setAttribute('role', 'menuitem');
    li.tabIndex  = -1;
    li.addEventListener('click', () => { closeToolbarMenus(); onPick(); });
    threadSwitcherMenu.appendChild(li);
    return li;
  };
  state.threads.filter(t => t.name !== '__brain__').forEach(t => {
    addItem((t.temporary ? TEMP_BADGE : '') + escHtml(t.name), t.id === state.activeId ? 'active' : '',
            () => switchThread(t.id));
  });
  addItem('+ New chat', 'new-chat-item', () => createThread());
  threadSwitcherMenu.hidden = false;
  threadSwitcherBtn.setAttribute('aria-expanded', 'true');
  (threadSwitcherMenu.querySelector('li.active') || threadSwitcherMenu.firstElementChild)?.focus();
});

threadSwitcherMenu.addEventListener('keydown', e => {
  const items = [...threadSwitcherMenu.querySelectorAll('li[role="menuitem"]')];
  const i = items.indexOf(document.activeElement);
  const go = n => { e.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
  if (e.key === 'ArrowDown')      go(i + 1);
  else if (e.key === 'ArrowUp')   go(i < 0 ? items.length - 1 : i - 1);
  else if (e.key === 'Home')      go(0);
  else if (e.key === 'End')       go(items.length - 1);
  else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); items[i]?.click(); }
  else if (e.key === 'Tab')       { closeToolbarMenus(); }
});

toolbarMoreBtn.addEventListener('click', e => {
  e.stopPropagation();
  const opening = toolbarMoreMenu.hidden;
  closeToolbarMenus();
  toolbarMoreMenu.hidden = !opening;
});

systemPromptToggleBtn.addEventListener('click', () => {
  systemPromptPanel.open = !systemPromptPanel.open;
  closeToolbarMenus();
});

document.addEventListener('click', closeToolbarMenus);
// Escape closes whatever overlay is open (menus, mobile drawers, mobile nav).
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  const anyOpen = !threadSwitcherMenu.hidden || !toolbarMoreMenu.hidden ||
    document.querySelector('.mobile-sidebar-backdrop.open, #nav-rail.open');
  if (!anyOpen) return;
  closeToolbarMenus();
  closeMobileSidebarDrawers();
  closeMobileNav();
});

modelSelect.addEventListener('change', () => {
  state.model = modelSelect.value;
  syncModelPickerEngine(modelSelect);
  save(); // persists model to current thread
});
homeModelSelect.addEventListener('change', () => {
  syncModelPickerEngine(homeModelSelect);
  homePick = { agentId: homeAgentSelect.value, model: homeModelSelect.value };
});
// Picking an agent on Home now brings its model along, as it does in Chat.
homeAgentSelect.addEventListener('change', async () => {
  const agent = agents.find(a => a.id === homeAgentSelect.value);
  if (agent) renderHomeModelOptions(pickModel(agent, await currentCapacity()));
  homePick = { agentId: homeAgentSelect.value, model: homeModelSelect.value };
});
// Every other model picker (agent editor, tasks, plans, pipelines, settings) is
// re-rendered in many places: colour them when they appear or change.
const MODEL_PICKER_IDS = ['agent-model', 'agent-fallback-model', 'task-model', 'plan-model', 'pd-pm-model',
                          'setting-default-model', 'model-select', 'home-model-select'];
function syncAllModelPickers() {
  for (const id of MODEL_PICKER_IDS) syncModelPickerEngine(document.getElementById(id));
}
document.addEventListener('change', e => {
  if (MODEL_PICKER_IDS.includes(e.target?.id)) syncModelPickerEngine(e.target);
});
let _pickerSyncPending = false;
new MutationObserver(() => {
  if (_pickerSyncPending) return;
  _pickerSyncPending = true;
  requestAnimationFrame(() => { _pickerSyncPending = false; syncAllModelPickers(); });
}).observe(document.body, { childList: true, subtree: true });

// Clearing or deleting the thread whose reply is streaming: stop that request
// and make sure its reply is thrown away rather than saved afterwards.
function discardLiveTurnFor(threadId) {
  const turn = liveChatTurn;
  if (!turn || turn.threadId !== threadId) return;
  turn.discarded = true;
  turn.el.remove();
  liveChatTurn = null;
  abortController?.abort();
}

clearBtn.addEventListener('click', () => {
  const t = activeThread();
  if (!t) return;
  discardLiveTurnFor(t.id);
  t.messages = [];
  t.name     = t.temporary ? 'Temporary chat' : 'New chat';
  if (!t.temporary) api('DELETE', `/api/threads/${t.id}/messages`).catch(() => {});
  renderSidebar();
  renderChat();
});

sendBtn.addEventListener('click', send);
abandonBtn.addEventListener('click', () => abortController?.abort());

userInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
});

// The full placeholder wraps to two lines in the one-row composer on phones,
// where it was clipped behind a scrollbar; use a short one at the mobile breakpoint.
{
  const fullPlaceholder = userInput.placeholder;
  const narrow = window.matchMedia('(max-width: 720px)');
  const syncPlaceholder = () => { userInput.placeholder = narrow.matches ? 'Message…' : fullPlaceholder; };
  narrow.addEventListener('change', syncPlaceholder);
  syncPlaceholder();
}

userInput.addEventListener('input', () => {
  userInput.style.height = 'auto';
  userInput.style.height = Math.min(userInput.scrollHeight, 160) + 'px';
});

let skillMatchTimer = null;
let skillMatchSeq   = 0;          // drops replies that arrive after newer input / a send
const dismissedSkillIds = new Set(); // "Dismiss" holds until the message is sent or cleared
function hideSkillSuggestion() {
  clearTimeout(skillMatchTimer);
  skillMatchSeq++;
  const chip = document.getElementById('chat-suggest-chip');
  chip.classList.add('hidden');
  chip.innerHTML = '';
}
userInput.addEventListener('input', () => {
  clearTimeout(skillMatchTimer);
  const text = userInput.value.trim();
  const chip = document.getElementById('chat-suggest-chip');
  if (!text) { dismissedSkillIds.clear(); hideSkillSuggestion(); return; }
  const seq = ++skillMatchSeq;
  skillMatchTimer = setTimeout(async () => {
    let match;
    try { match = await api('POST', '/api/skills/match', { text }); } catch (_) { match = null; }
    if (seq !== skillMatchSeq) return;
    let skillId = null, skillName = null;
    if (match?.skillId) {
      skillId = match.skillId;
      skillName = match.name;
    } else {
      // No match (or an in-band error, or no eligible embeddings server-side) —
      // always fall back to the substring/triggers check before giving up.
      const lower = text.toLowerCase();
      const fallback = skills.find(s => (s.triggers || []).some(t => lower.includes(t)));
      if (fallback) { skillId = fallback.id; skillName = fallback.name; }
    }
    // Don't re-offer a skill that is already pinned or that was just dismissed.
    const skillSelect = document.getElementById('skill-select');
    if (skillId && skillSelect.value !== skillId && !dismissedSkillIds.has(skillId)) {
      chip.classList.remove('hidden');
      chip.innerHTML = `Use <b>${escHtml(skillName)}</b> skill? <button type="button" class="chip-accept">Accept</button><button type="button" class="chip-dismiss">Dismiss</button>`;
      chip.querySelector('.chip-accept').addEventListener('click', () => {
        skillSelect.value = skillId;
        hideSkillSuggestion();
        userInput.focus();
      });
      chip.querySelector('.chip-dismiss').addEventListener('click', () => {
        dismissedSkillIds.add(skillId);
        hideSkillSuggestion();
        userInput.focus();
      });
    } else {
      hideSkillSuggestion();
    }
  }, 400);
});

document.addEventListener('keydown', e => {
  const tag = document.activeElement?.tagName;
  if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
    e.preventDefault();
    userInput.focus();
  }
});

// ── Plans ─────────────────────────────────────────────────────────────────────

let plans          = [];
let activePlanName = null;
let planHistory    = [];
let planAbort      = null;
let planBusy       = false;
let planPreviewMode = false;

async function loadPlanList() {
  try {
    const r = await fetch('/api/plans');
    if (r.ok) plans = (await r.json()).filter(name => !name.startsWith('.'));
    else plans = [];
  } catch (_) { plans = []; }
}

async function fetchPlanContent(name) {
  try {
    const r = await fetch(`/api/plans/${encodeURIComponent(name)}`);
    return r.ok ? await r.text() : '';
  } catch (_) { return ''; }
}

async function writePlan(name, content) {
  return fetch(`/api/plans/${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: content,
  }).catch(() => {});
}

async function deletePlanFile(name) {
  await fetch(`/api/plans/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {});
}

async function createPlan() {
  const date = new Date().toISOString().slice(0, 10);
  let name = `Plan ${date}.md`;
  let n = 2;
  while (plans.includes(name)) name = `Plan ${date} ${n++}.md`;
  await writePlan(name, '');
  await loadPlanList();
  renderPlanList();
  openPlan(name);
}

async function openPlan(name) {
  activePlanName = name;
  planHistory = [];
  const content = await fetchPlanContent(name);
  renderPlanList();
  renderPlanEditor(name, content);
}

function renderPlanList() {
  const list = document.getElementById('plan-list');
  if (!list) return;
  if (plans.length === 0) {
    list.innerHTML = '<li class="sidebar-empty">No plans yet</li>';
    return;
  }
  list.innerHTML = plans.map(name => `
    <li class="sidebar-item${name === activePlanName ? ' active' : ''}" data-name="${escHtml(name)}">
      ${escHtml(name.replace(/\.md$/, ''))}
    </li>
  `).join('');
  list.querySelectorAll('.sidebar-item').forEach(li =>
    li.addEventListener('click', () => openPlan(li.dataset.name))
  );
}

const PLAN_PROMPTS = {
  editor: {
    label: 'Plan editor (default)',
    text:  'You are a plan editor. The user will give you instructions to modify, restructure, or extend the plan. Respond with ONLY the complete updated plan — no preamble, no explanation, no code fences. Your entire response replaces the current plan.',
  },
  drafter: {
    label: 'Draft from scratch',
    text:  'You are a planning assistant. The user will describe what they need and you will write a clear, structured plan. Respond with ONLY the plan content. Your response becomes the plan.',
  },
  critic: {
    label: 'Critic & improve',
    text:  'You are a critical planning assistant. Find weaknesses or gaps in the plan and rewrite it to address them. Respond with ONLY the improved plan — no commentary. Your response replaces the current plan.',
  },
  custom: {
    label: 'Custom',
    text:  '',
  },
};

const PLAN_FORMAT_BUTTONS = [
  { md: 'bold',     label: '<b>B</b>',    title: 'Bold' },
  { md: 'italic',   label: '<i>I</i>',    title: 'Italic' },
  { md: 'code',     label: '&lt;/&gt;',   title: 'Inline code' },
  { md: 'ul',       label: '≡',      title: 'Bullet list' },
  { md: 'ol',       label: '1.',          title: 'Numbered list' },
  { md: 'quote',    label: '”',      title: 'Quote' },
];

const PLAN_FORMAT_BLOCKS = [
  { md: 'codeblock', label: 'Code block' },
  { md: 'link',      label: 'Link' },
  { md: 'hr',        label: 'Divider' },
];

function renderPlanEditor(name, content) {
  const main = document.getElementById('plans-main');
  planPreviewMode = false;
  const presetOptions = Object.entries(PLAN_PROMPTS)
    .map(([k, v]) => `<option value="${k}">${escHtml(v.label)}</option>`).join('');

  const formatButtons = PLAN_FORMAT_BUTTONS
    .map(b => `<button type="button" class="pft-btn" data-md="${b.md}" title="${escHtml(b.title)}">${b.label}</button>`)
    .join('');
  const formatBlocks = PLAN_FORMAT_BLOCKS
    .map(b => `<button type="button" class="pft-btn pft-btn-wide" data-md="${b.md}">${escHtml(b.label)}</button>`)
    .join('');

  main.innerHTML = `
    <div class="plans-toolbar">
      <input type="text" id="plan-title" class="plan-title-input" value="${escHtml(name.replace(/\.md$/, ''))}">
      <select id="plan-model">
        ${modelOptionsHtml(state.model)}
      </select>
      <button id="plan-preview-toggle" class="plan-preview-toggle">Preview</button>
      <button id="delete-plan-btn" class="btn-danger">Delete</button>
      <button id="save-plan-btn">Save</button>
    </div>
    <div class="plans-body">
      <div class="plans-editor-col">
        <textarea id="plan-textarea" placeholder="Start writing your plan...">${escHtml(content)}</textarea>
        <div id="plan-preview" class="plan-preview" hidden></div>
      </div>
      <div class="plan-format-toolbar">
        <div class="pft-group">
          <label class="pft-label">Style</label>
          <select id="plan-heading-select" title="Text style">
            <option value="h0">Paragraph</option>
            <option value="h1">Heading 1</option>
            <option value="h2">Heading 2</option>
            <option value="h3">Heading 3</option>
          </select>
        </div>
        <div class="pft-group pft-row">${formatButtons}</div>
        <div class="pft-group">${formatBlocks}</div>
      </div>
    </div>
    <div class="plan-chat-panel">
      <details class="plan-prompt-details">
        <summary class="plan-prompt-summary">
          <span>AI mode:</span>
          <select id="plan-prompt-preset" onclick="event.stopPropagation()">${presetOptions}</select>
        </summary>
        <textarea id="plan-system-prompt" class="plan-system-prompt-ta" rows="3">${escHtml(PLAN_PROMPTS.editor.text)}</textarea>
      </details>
      <div id="plan-chat-window"></div>
      <div class="plan-input-area">
        <textarea id="plan-user-input" placeholder="Instruct the AI to edit the plan… (Enter to send)" rows="2"></textarea>
        <div class="plan-input-actions">
          <button id="plan-abandon-btn" hidden>Abandon</button>
          <button id="plan-send-btn">Send</button>
          <button id="plan-execute-btn" class="btn-motion">▶ Execute plan</button>
        </div>
      </div>
    </div>`;

  // Preset selector fills the system prompt textarea
  document.getElementById('plan-prompt-preset').addEventListener('change', e => {
    const prompt = PLAN_PROMPTS[e.target.value];
    document.getElementById('plan-system-prompt').value = prompt?.text ?? '';
  });

  document.getElementById('plan-preview-toggle').addEventListener('click', () => setPlanPreviewMode(!planPreviewMode));

  document.querySelectorAll('.plan-format-toolbar .pft-btn').forEach(btn =>
    btn.addEventListener('click', () => applyPlanFormat(btn.dataset.md))
  );
  document.getElementById('plan-heading-select').addEventListener('change', e => {
    applyPlanFormat(e.target.value);
    e.target.value = 'h0';
  });

  document.getElementById('save-plan-btn').addEventListener('click', async () => {
    const title   = document.getElementById('plan-title').value.trim() || 'untitled';
    const newName = title.endsWith('.md') ? title : `${title}.md`;
    const text    = document.getElementById('plan-textarea').value;
    if (newName !== activePlanName) {
      await deletePlanFile(activePlanName);
      activePlanName = newName;
    }
    await writePlan(activePlanName, text);
    await loadPlanList();
    renderPlanList();
    const btn = document.getElementById('save-plan-btn');
    if (btn) { btn.textContent = 'Saved!'; setTimeout(() => { if (btn) btn.textContent = 'Save'; }, 1500); }
  });

  document.getElementById('delete-plan-btn').addEventListener('click', async () => {
    if (!confirm(`Delete "${activePlanName}"?`)) return;
    await deletePlanFile(activePlanName);
    activePlanName = null;
    planHistory    = [];
    await loadPlanList();
    renderPlanList();
    main.innerHTML = '<p class="empty-state">Select a plan or create a new one</p>';
  });

  const sendBtn    = document.getElementById('plan-send-btn');
  const abandonBtn = document.getElementById('plan-abandon-btn');
  const input      = document.getElementById('plan-user-input');

  sendBtn.addEventListener('click', sendPlanMessage);
  document.getElementById('plan-execute-btn').addEventListener('click', setPlanInMotion);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendPlanMessage(); }
  });
  abandonBtn.addEventListener('click', () => { if (planAbort) planAbort.abort(); });
}

function setPlanPreviewMode(on) {
  planPreviewMode = on;
  const ta      = document.getElementById('plan-textarea');
  const preview = document.getElementById('plan-preview');
  const toggle  = document.getElementById('plan-preview-toggle');
  const toolbar = document.querySelector('.plan-format-toolbar');
  if (!ta || !preview) return;
  if (on) {
    preview.innerHTML = marked.parse(ta.value || '');
    ta.hidden = true;
    preview.hidden = false;
    toggle?.classList.add('active');
    if (toggle) toggle.textContent = 'Edit';
    toolbar?.classList.add('pft-disabled');
  } else {
    ta.hidden = false;
    preview.hidden = true;
    toggle?.classList.remove('active');
    if (toggle) toggle.textContent = 'Preview';
    toolbar?.classList.remove('pft-disabled');
    ta.focus();
  }
}

function applyPlanFormat(action) {
  if (planPreviewMode) setPlanPreviewMode(false);
  const ta = document.getElementById('plan-textarea');
  if (!ta) return;

  const value = ta.value;
  const start = ta.selectionStart;
  const end   = ta.selectionEnd;
  const selected = value.slice(start, end);

  const wrapSelection = (before, after, placeholder) => {
    const inner = selected || placeholder;
    ta.setRangeText(before + inner + after, start, end, selected ? 'end' : 'select');
    if (!selected) {
      ta.selectionStart = start + before.length;
      ta.selectionEnd   = start + before.length + placeholder.length;
    }
  };

  const currentLineRange = () => {
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    let lineEnd = value.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = value.length;
    return [lineStart, lineEnd];
  };

  const prefixLines = prefix => {
    const [lineStart, lineEnd] = currentLineRange();
    const lines = value.slice(lineStart, lineEnd).split('\n');
    const already = lines.every(l => l.startsWith(prefix));
    const out = already ? lines.map(l => l.slice(prefix.length)) : lines.map(l => prefix + l);
    ta.setRangeText(out.join('\n'), lineStart, lineEnd, 'end');
  };

  const insertBlock = text => {
    const before = start > 0 && value[start - 1] !== '\n' ? '\n' : '';
    ta.setRangeText(before + text, start, end, 'end');
  };

  switch (action) {
    case 'bold':      wrapSelection('**', '**', 'bold text'); break;
    case 'italic':    wrapSelection('_', '_', 'italic text'); break;
    case 'code':      wrapSelection('`', '`', 'code'); break;
    case 'quote':     prefixLines('> '); break;
    case 'ul':        prefixLines('- '); break;
    case 'ol': {
      const [lineStart, lineEnd] = currentLineRange();
      const lines = value.slice(lineStart, lineEnd).split('\n');
      ta.setRangeText(lines.map((l, i) => `${i + 1}. ${l}`).join('\n'), lineStart, lineEnd, 'end');
      break;
    }
    case 'codeblock': insertBlock(`\`\`\`\n${selected || 'code'}\n\`\`\`\n`); break;
    case 'link':      wrapSelection('[', '](url)', 'link text'); break;
    case 'hr':         insertBlock('\n---\n'); break;
    case 'h0': case 'h1': case 'h2': case 'h3': {
      const level = Number(action.slice(1));
      const [lineStart, lineEnd] = currentLineRange();
      const stripped = value.slice(lineStart, lineEnd).replace(/^#{1,6}\s*/, '');
      ta.setRangeText((level ? '#'.repeat(level) + ' ' : '') + stripped, lineStart, lineEnd, 'end');
      break;
    }
  }
  ta.focus();
}

function addPlanUserBubble(text) {
  const win = document.getElementById('plan-chat-window');
  if (!win) return;
  const div = document.createElement('div');
  div.className = 'plan-message user';
  div.innerHTML = `<div class="plan-bubble">${escHtml(text)}</div>`;
  win.appendChild(div);
  win.scrollTop = win.scrollHeight;
}

function addPlanStatus(text, isError = false) {
  const win = document.getElementById('plan-chat-window');
  if (!win) return;
  const div = document.createElement('div');
  div.className = `plan-status${isError ? ' plan-status-error' : ''}`;
  div.textContent = text;
  win.appendChild(div);
  win.scrollTop = win.scrollHeight;
  return div;
}

async function sendPlanMessage() {
  if (planBusy) return;
  const input = document.getElementById('plan-user-input');
  const text  = input?.value.trim();
  if (!text) return;
  input.value = '';

  const model       = document.getElementById('plan-model')?.value || models[0] || '';
  const planContent = document.getElementById('plan-textarea')?.value || '';
  const basePrompt  = document.getElementById('plan-system-prompt')?.value || PLAN_PROMPTS.editor.text;
  const systemPrompt = buildPlanSystemPrompt(basePrompt, planContent);

  addPlanUserBubble(text);
  planHistory.push({ role: 'user', content: text });

  const sendBtn    = document.getElementById('plan-send-btn');
  const abandonBtn = document.getElementById('plan-abandon-btn');
  sendBtn.hidden    = true;
  abandonBtn.hidden = false;
  planBusy = true;

  const statusEl = addPlanStatus('Writing…');
  const ta       = document.getElementById('plan-textarea');
  let full       = '';

  planAbort = new AbortController();
  try {
    const resp = await fetch(`${await resolveOllama()}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: systemPrompt }, ...planHistory],
        stream: true,
      }),
      signal: planAbort.signal,
    });
    const reader = resp.body.getReader();
    const dec    = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const line of dec.decode(value).split('\n')) {
        if (!line.trim()) continue;
        try {
          const chunk = JSON.parse(line);
          full += chunk.message?.content || '';
          if (ta) ta.value = full;
        } catch (_) {}
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') {
      if (statusEl) { statusEl.textContent = `Error: ${e.message}`; statusEl.classList.add('plan-status-error'); }
      planHistory.pop();
      planBusy = false;
      sendBtn.hidden = false; abandonBtn.hidden = true;
      return;
    }
  }

  if (full) planHistory.push({ role: 'assistant', content: full });
  if (statusEl) statusEl.textContent = '✓ Plan updated';

  planAbort = null;
  planBusy  = false;
  sendBtn.hidden    = false;
  abandonBtn.hidden = true;
}

function buildPlanSystemPrompt(basePrompt, planContent) {
  const agentCtx = agents.length
    ? '\n\nAvailable agents you can reference and assign tasks to:\n' +
      agents.map(a =>
        `  • "${a.name}"  id: ${a.id}  model: ${a.model}` +
        (a.systemPrompt ? `\n    Purpose: ${a.systemPrompt.slice(0, 200)}` : '')
      ).join('\n')
    : '';
  return basePrompt + agentCtx + (planContent ? `\n\nCurrent plan:\n\n${planContent}` : '');
}

async function setPlanInMotion() {
  const planContent = document.getElementById('plan-textarea')?.value?.trim();
  if (!planContent) { addPlanStatus('Write a plan first.', true); return; }

  const model = document.getElementById('plan-model')?.value || models[0] || '';
  const btn   = document.getElementById('plan-execute-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Generating…'; }

  const agentList = agents.length
    ? agents.map(a =>
        `  - name: "${a.name}", id: "${a.id}", model: "${a.model}"` +
        (a.systemPrompt ? `, purpose: "${a.systemPrompt.slice(0, 150).replace(/"/g, "'")}"` : '')
      ).join('\n')
    : '  (no agents created yet — tasks will use the default model)';

  const prompt =
    `You are given a plan and a list of available agents. Break the plan into concrete, executable tasks.\n\n` +
    `Available agents:\n${agentList}\n\n` +
    `Plan:\n${planContent}\n\n` +
    `Respond with ONLY a JSON array — no markdown fences, no explanation:\n` +
    `[{"name":"Short task name","agentId":"exact-id-or-null","promptTemplate":"Full prompt to send for this task"}]`;

  addPlanStatus('Analyzing plan…');
  try {
    const resp = await fetch(`${await resolveOllama()}/api/chat`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: false }),
    });
    const data = await resp.json();
    const raw  = (data.message?.content || '').replace(/^```(?:json)?\n?/m, '').replace(/\n?```$/m, '').trim();
    const proposed = JSON.parse(raw);
    if (!Array.isArray(proposed) || !proposed.length) throw new Error('No tasks returned');
    renderTaskPreview(proposed);
  } catch (e) {
    addPlanStatus(`Could not generate tasks: ${e.message}`, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '▶ Execute plan'; }
  }
}

function renderTaskPreview(proposed) {
  const win = document.getElementById('plan-chat-window');
  if (!win) return;
  win.querySelector('.task-preview-block')?.remove();

  const block = document.createElement('div');
  block.className = 'task-preview-block';

  const cards = proposed.map(t => {
    const agent = agents.find(a => a.id === t.agentId);
    return `<div class="task-preview-card">
      <div class="task-preview-name">${escHtml(t.name || 'Unnamed')}</div>
      ${agent ? `<span class="task-preview-agent">${escHtml(agent.name)}</span>` : ''}
      <div class="task-preview-prompt">${escHtml(t.promptTemplate || '')}</div>
    </div>`;
  }).join('');

  block.innerHTML = `
    <div class="task-preview-header">Proposed tasks (${proposed.length})</div>
    ${cards}
    <div class="task-preview-actions">
      <button class="tpa-cancel">Cancel</button>
      <button class="tpa-confirm btn-primary">Create ${proposed.length} task${proposed.length !== 1 ? 's' : ''}</button>
    </div>`;

  block.querySelector('.tpa-cancel').addEventListener('click', () => block.remove());
  block.querySelector('.tpa-confirm').addEventListener('click', async () => {
    for (const t of proposed) {
      const agent = agents.find(a => a.id === t.agentId);
      const task = {
        id:             uid(),
        name:           t.name || 'Unnamed',
        model:          agent?.model || state.model || models[0] || '',
        agentId:        t.agentId || null,
        promptTemplate: t.promptTemplate || '',
        schedule:       { ...SCHEDULE_DEFAULT },
      };
      tasks.unshift(task);
      await api('POST', '/api/tasks', task).catch(() => {});
    }
    block.innerHTML = `<div class="plan-status">✓ ${proposed.length} task${proposed.length !== 1 ? 's' : ''} created — switch to Tasks to review them</div>`;
  });

  win.appendChild(block);
  win.scrollTop = win.scrollHeight;
}

document.getElementById('new-plan-btn').addEventListener('click', createPlan);

// ── Action block system ───────────────────────────────────────────────────────
// Reusable: brain chat, future agent/task output.
// Model emits ```action\n{...}\n``` fences; frontend parses and renders confirm cards.

const ACTION_FENCE_RE = /```action\n([\s\S]*?)\n```/g;

function parseActionBlocks(text) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(ACTION_FENCE_RE)) {
    if (m.index > last) parts.push({ type: 'text', content: text.slice(last, m.index) });
    try {
      parts.push({ type: 'action', parsed: JSON.parse(m[1].trim()) });
    } catch (_) {
      // Malformed JSON — render as text so nothing is silently swallowed
      parts.push({ type: 'text', content: m[0] });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ type: 'text', content: text.slice(last) });
  return parts;
}

function renderWithActions(container, text) {
  container.innerHTML = '';
  for (const part of parseActionBlocks(text)) {
    if (part.type === 'text') {
      if (part.content.trim()) {
        const div = document.createElement('div');
        div.innerHTML = marked.parse(part.content);
        container.appendChild(div);
      }
    } else {
      container.appendChild(buildActionCard(part.parsed));
    }
  }
}

const ACTION_LABELS = {
  create_agent: 'Create Agent',
  create_task:  'Create Task',
  create_plan:  'Create Plan',
  write_file:   'Write File',
  list_files:   'List Files',
  web_search:   'Web Search',
  web_fetch:    'Web Fetch',
};

function buildActionCard(action) {
  const card = document.createElement('div');
  card.className = 'action-card';

  const label = ACTION_LABELS[action.type] || action.type;
  const fields = Object.entries(action)
    .filter(([k]) => k !== 'type')
    .map(([k, v]) => {
      const display = typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
      return `<div class="acf-row">
        <span class="acf-key">${escHtml(k)}</span>
        <span class="acf-val">${escHtml(display.slice(0, 300))}${display.length > 300 ? '…' : ''}</span>
      </div>`;
    }).join('');

  card.innerHTML = `
    <div class="action-card-hdr">
      <span class="action-card-type">${escHtml(label)}</span>
    </div>
    <div class="action-card-fields">${fields}</div>
    <div class="action-card-footer">
      <button class="action-dismiss">Dismiss</button>
      <button class="action-confirm btn-primary">Confirm</button>
    </div>`;

  const footer = card.querySelector('.action-card-footer');

  card.querySelector('.action-dismiss').addEventListener('click', () => {
    footer.innerHTML = '<span class="action-status action-status-dim">Dismissed</span>';
  });

  card.querySelector('.action-confirm').addEventListener('click', async () => {
    const btn = card.querySelector('.action-confirm');
    btn.disabled = true;
    btn.textContent = 'Working…';
    card.querySelector('.action-dismiss').disabled = true;
    try {
      const result = await executeAction(action);
      const statusText = typeof result === 'string' ? result : (result?.status || 'Done');
      footer.innerHTML = `<span class="action-status action-status-ok">✓ ${escHtml(statusText)}</span>`;
      // Web actions return {status, followUp, preview} — show preview + "Send to chat" button
      if (result?.followUp) {
        const preview = document.createElement('pre');
        preview.className = 'action-web-result';
        preview.textContent = (result.preview ?? result.followUp).slice(0, 800);
        card.querySelector('.action-card-fields').appendChild(preview);
        const sendBtn = document.createElement('button');
        sendBtn.className = 'btn-primary';
        sendBtn.textContent = 'Send to chat';
        sendBtn.style.marginLeft = '8px';
        footer.appendChild(sendBtn);
        sendBtn.addEventListener('click', async () => {
          sendBtn.disabled = true;
          sendBtn.textContent = 'Sending…';
          await sendHomeBrainMessage(result.followUp);
          sendBtn.textContent = 'Sent ✓';
        });
      }
    } catch (e) {
      footer.innerHTML = `
        <span class="action-status action-status-err">${escHtml(e.message)}</span>
        <button class="action-confirm btn-primary">Retry</button>`;
      footer.querySelector('.action-confirm').addEventListener('click', async (ev) => {
        ev.target.disabled = true;
        ev.target.textContent = 'Working…';
        try {
          const result = await executeAction(action);
          const statusText = typeof result === 'string' ? result : (result?.status || 'Done');
          footer.innerHTML = `<span class="action-status action-status-ok">✓ ${escHtml(statusText)}</span>`;
        } catch (e2) {
          ev.target.disabled = false;
          ev.target.textContent = 'Retry';
          footer.querySelector('.action-status-err').textContent = e2.message;
        }
      });
    }
  });

  if (brainAutoAccept) {
    footer.innerHTML = '<span class="action-status action-status-dim">⚡ Auto-executing…</span>';
    (async () => {
      try {
        const result = await executeAction(action);
        const statusText = typeof result === 'string' ? result : (result?.status || 'Done');
        footer.innerHTML = `<span class="action-status action-status-ok">⚡ ${escHtml(statusText)}</span>`;
        if (result?.followUp) {
          const preview = document.createElement('pre');
          preview.className = 'action-web-result';
          preview.textContent = (result.preview ?? result.followUp).slice(0, 800);
          card.querySelector('.action-card-fields').appendChild(preview);
          const sendBtn = document.createElement('button');
          sendBtn.className = 'btn-primary';
          sendBtn.textContent = 'Send to chat';
          sendBtn.style.marginLeft = '8px';
          footer.appendChild(sendBtn);
          sendBtn.addEventListener('click', async () => {
            sendBtn.disabled = true;
            sendBtn.textContent = 'Sending…';
            await sendHomeBrainMessage(result.followUp);
            sendBtn.textContent = 'Sent ✓';
          });
        }
      } catch (e) {
        footer.innerHTML = `<span class="action-status action-status-err">⚡ Failed: ${escHtml(e.message)}</span>`;
      }
    })();
  }

  return card;
}

async function executeAction(action) {
  switch (action.type) {

    case 'create_agent': {
      const agent = {
        id:           uid(),
        name:         action.name         || 'New agent',
        model:        action.model        || models[0] || '',
        systemPrompt: action.systemPrompt || '',
        temperature:  action.temperature  ?? 0.7,
        topP:         action.topP         ?? 0.9,
        contextLen:   action.contextLen   ?? 4096,
      };
      agents.unshift(agent);
      await api('POST', '/api/agents', agent);
      refreshAgentDropdown();
      return `Agent "${agent.name}" created`;
    }

    case 'create_task': {
      const task = {
        id:             uid(),
        name:           action.name           || 'New task',
        model:          action.model          || models[0] || '',
        agentId:        action.agentId        || null,
        promptTemplate: action.promptTemplate || '',
        schedule:       action.schedule       || { type: 'manual' },
      };
      tasks.unshift(task);
      await api('POST', '/api/tasks', task);
      return `Task "${task.name}" created`;
    }

    case 'create_plan': {
      let name = action.name || `Plan ${new Date().toISOString().slice(0, 10)}`;
      if (!name.endsWith('.md')) name += '.md';
      await writePlan(name, action.content || '');
      await loadPlanList();
      return `Plan "${name}" created`;
    }

    case 'write_file': {
      const relPath = action.path || '';
      if (!relPath) throw new Error('write_file requires a path');
      const r = await fetch(`/api/project/files/${relPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: action.content || '',
      });
      if (!r.ok) throw new Error(`Server returned ${r.status}`);
      return `Written: ${relPath}`;
    }

    case 'list_files': {
      const listing = await api('GET', '/api/project/files');
      // Listing is already visible in the action card fields via buildActionCard.
      // Return a summary for the status line.
      const count = (listing || []).length;
      return `${count} file${count !== 1 ? 's' : ''} found`;
    }

    case 'web_search': {
      const query = (action.query || '').trim();
      if (!query) throw new Error('web_search requires a query');
      const r = await api('GET', `/api/web/search?q=${encodeURIComponent(query)}`);
      if (r.error && !r.results?.length) throw new Error(r.error);
      const lines = (r.results || []).map((x, i) =>
        `${i + 1}. ${x.title}\n   ${x.url}\n   ${x.snippet}`
      ).join('\n\n');
      const followUp = `Web search results for "${query}":\n\n${lines || '(no results)'}`;
      return { status: `${r.results?.length ?? 0} results`, followUp, preview: lines || '(no results)' };
    }

    case 'web_fetch': {
      const url = (action.url || '').trim();
      if (!url) throw new Error('web_fetch requires a url');
      const r = await api('GET', `/api/web/fetch?url=${encodeURIComponent(url)}`);
      if (r.error) throw new Error(r.error);
      const followUp = `Content fetched from ${url}:\n\n${r.content}`;
      return { status: 'Fetched', followUp, preview: r.content.slice(0, 800) };
    }

    // Future: edit_file, delete_file, read_file, run_command, …

    default:
      throw new Error(`Unknown action type: "${action.type}"`);
  }
}

// ── Pipelines ─────────────────────────────────────────────────────────────────

let pipelines    = [];
let activePipe   = null;         // full pipeline obj with .steps[]
let pipeCanvas   = { x: 80, y: 60, scale: 1 };
let pipeNodes    = {};           // nodeId → { el, x, y }
let pipeRunning  = false;
let pipeActiveJobId = null;      // job id of the in-flight run (for cancel)
let pipeRunAbort = null;
let pipeRunData  = null;         // stepIndex → step-run object
let pipeTurnData = null;         // turnIndex → turn object (dynamic-mode pipelines only)
let pipeDetailId = null;
let pipeViewMode = 'edit';       // 'edit' | 'run'
let pipeRunBarInterval = null;
let pipeRunStartTime   = null;
let pipeThinkStreamEl  = null;  // live stream div inside think panel
let pipeThinkReasonEl  = null;  // live reasoning (model thinking) div inside think panel
let pipeThinkStreamText = '';   // raw markdown accumulated for pipeThinkStreamEl
let pipeThinkReasonText = '';   // raw markdown accumulated for pipeThinkReasonEl
let pipeCurrentRunId   = null;  // run id of the in-flight / just-finished run
let pipeAwaitingRunId  = null;  // run id parked at the feedback gate
let pipeRuns           = [];    // run history of the active pipeline (newest first)
let pipeViewedRunId    = null;  // run currently shown on the canvas in run mode

const STEP_W = 224, STEP_H = 134, PM_W = 200, PM_H = 84;

// perspective: nodes lower on the canvas sit closer to the camera and render larger
function depthScale(y) {
  const t = Math.max(0, Math.min(1, y / 900));
  return 0.78 + t * 0.40;
}
// depth is applied as CSS zoom so text re-rasterizes at its true size (crisp,
// unlike transform scale). zoom multiplies the element's own left/top, so the
// position vars are written pre-divided; --lx1/--ly1 hold the hover position,
// where zoom snaps to max(1, depth) with the card kept centered in place.
function placeNode(el, x, y) {
  const small = el.dataset.id === '__pm__' || el.dataset.id === '__feedback__';
  const w = small ? PM_W : STEP_W, h = small ? PM_H : STEP_H;
  const z  = depthScale(y);
  const hz = Math.max(1, z);
  el.style.setProperty('--depth', z.toFixed(3));
  el.style.setProperty('--depth-hover', hz.toFixed(3));
  el.style.setProperty('--lx', (x / z).toFixed(2) + 'px');
  el.style.setProperty('--ly', (y / z).toFixed(2) + 'px');
  el.style.setProperty('--lx1', ((x + (z - hz) * w / 2) / hz).toFixed(2) + 'px');
  el.style.setProperty('--ly1', ((y + (z - hz) * h / 2) / hz).toFixed(2) + 'px');
}

// ── List ──────────────────────────────────────────────────────────────────────

async function loadPipelines() {
  try { pipelines = await api('GET', '/api/pipelines'); } catch (_) { pipelines = []; }
}

function renderPipeList() {
  const el = document.getElementById('pipe-list');
  if (!el) return;
  el.innerHTML = pipelines.length
    ? pipelines.map(p => `
        <div class="pipe-list-item${activePipe?.id === p.id ? ' active' : ''}" data-id="${p.id}">
          <span class="pipe-list-name">${escHtml(p.name)}</span>
          <button class="pipe-list-del" data-id="${p.id}">×</button>
        </div>`).join('')
    : '<div class="pipe-empty-hint">No pipelines yet</div>';
  el.querySelectorAll('.pipe-list-item').forEach(row =>
    row.addEventListener('click', e => {
      if (!e.target.classList.contains('pipe-list-del')) selectPipeline(row.dataset.id);
    })
  );
  el.querySelectorAll('.pipe-list-del').forEach(btn =>
    btn.addEventListener('click', e => { e.stopPropagation(); deletePipeline(btn.dataset.id); })
  );
}

async function selectPipeline(id) {
  try { activePipe = await api('GET', `/api/pipelines/${id}`); } catch (_) { return; }
  pipeRunData = null;
  pipeViewedRunId = null;
  renderPipeList();
  setPipeSidebarView('runs');
  refreshPipeRuns();
  pipeBtns(true);
  document.getElementById('pipe-name-label').textContent = activePipe.name;
  document.getElementById('pipe-canvas-empty').style.display = 'none';
  setPipeViewMode('edit');
  fitPipeCanvas();

  // Open in run view when there's history; live-reconnect if a job is in flight
  const jobs = await api('GET', `/api/jobs?pipeline_id=${activePipe.id}`).catch(() => null);
  const active = jobs?.find(j => j.status === 'running' || j.status === 'queued');
  if (active) maybeReconnectRunningJob(active);
  else enterRunView({ fallbackToEdit: true });
}

async function createPipeline() {
  const r = await api('POST', '/api/pipelines', { name: 'New Pipeline', goal: '' });
  if (!r?.id) return;
  await loadPipelines();
  await selectPipeline(r.id);
  openPipeDetail('settings');
}

async function deletePipeline(id) {
  if (!confirm('Delete this pipeline and all run history?')) return;
  await api('DELETE', `/api/pipelines/${id}`);
  if (activePipe?.id === id) {
    activePipe = null;
    pipeRuns = [];
    pipeViewedRunId = null;
    pipeBtns(false);
    document.getElementById('pipe-name-label').textContent = 'No pipeline selected';
    document.getElementById('pipe-canvas-empty').style.display = '';
    clearPipeCanvas();
    closePipeDetail();
    setPipeSidebarView('list');
    renderPipeRunList();
  }
  await loadPipelines();
  renderPipeList();
}

function pipeBtns(on) {
  ['pipe-run-btn','pipe-add-step-btn','pipe-fit-btn','pipe-runs-btn','pipe-settings-btn','pipe-mode-edit','pipe-mode-run']
    .forEach(id => { const b = document.getElementById(id); if (b) b.disabled = !on; });
}

// ── View mode (edit ↔ run) ────────────────────────────────────────────────────

// Run mode is a monitor: layout drag stays available, structural edits are locked
function setPipeViewMode(mode) {
  pipeViewMode = mode;
  document.getElementById('pipe-mode-edit')?.classList.toggle('active', mode === 'edit');
  document.getElementById('pipe-mode-run')?.classList.toggle('active', mode === 'run');
  const addBtn = document.getElementById('pipe-add-step-btn');
  const setBtn = document.getElementById('pipe-settings-btn');
  if (addBtn && activePipe) addBtn.disabled = mode === 'run' || pipeRunning || activePipe.mode === 'dynamic';
  if (setBtn && activePipe) setBtn.disabled = mode === 'run';
  renderPipeCanvas();
  if (!pipeRunning) showViewedRunBar();
  // refresh an open step detail so it matches the mode (edit form vs run output)
  if (pipeDetailId && !['settings', 'replay', 'jobs'].includes(pipeDetailId)) {
    openPipeDetail(pipeDetailId);
  }
}

// Flip to run view showing the latest run (the live one while a run is in flight)
async function enterRunView(opts = {}) {
  if (!activePipe) return;
  if (pipeRunning) { setPipeViewMode('run'); return; }
  let runs = [];
  try { runs = await api('GET', `/api/pipelines/${activePipe.id}/runs`) || []; } catch (_) {}
  pipeRuns = runs;
  if (!runs.length && opts.fallbackToEdit) { renderPipeRunList(); return; }
  if (runs.length) {
    pipeViewedRunId = runs[0].id;
    try {
      const run = await api('GET', `/api/pipeline-runs/${runs[0].id}`);
      if (activePipe.mode === 'dynamic') applyRunTurnData(run); else applyRunStepData(run);
    } catch (_) {}
  }
  renderPipeRunList();
  setPipeViewMode('run');
}

// Canvas + step detail show each step's latest iteration of the given run
function applyRunStepData(run) {
  const stepRuns = run.stepRuns || [];
  const latest = {};
  stepRuns.forEach(sr => {
    const it = sr.iteration || 0;
    if (!latest[sr.stepIndex] || it >= (latest[sr.stepIndex].iteration || 0)) latest[sr.stepIndex] = sr;
  });
  pipeRunData = Object.values(latest);
}

function applyRunTurnData(run) {
  pipeTurnData = [];
  (run.turns || []).forEach(t => {
    pipeTurnData[t.turnIndex] = { ...t, superseded: t.supersededBy != null };
  });
}

// ── Sidebar run history ───────────────────────────────────────────────────────

function runLabel(run) {
  const i  = pipeRuns.findIndex(r => r.id === run.id);
  const n  = i === -1 ? '' : `Run ${pipeRuns.length - i}`;
  const ts = (run.startedAt || '').slice(5, 16).replace('T', ' ');
  return [n, ts].filter(Boolean).join(' · ');
}

async function refreshPipeRuns() {
  if (!activePipe) { pipeRuns = []; renderPipeRunList(); return; }
  try { pipeRuns = await api('GET', `/api/pipelines/${activePipe.id}/runs`) || []; } catch (_) { pipeRuns = []; }
  renderPipeRunList();
}

// Sidebar drill-down: 'list' shows all pipelines, 'runs' shows the active pipe's runs
function setPipeSidebarView(view) {
  const runs = view === 'runs';
  document.getElementById('pipe-sidebar-header')?.classList.toggle('hidden', runs);
  document.getElementById('pipe-list')?.classList.toggle('hidden', runs);
  document.getElementById('pipe-runs-header')?.classList.toggle('hidden', !runs);
  document.getElementById('pipe-run-list')?.classList.toggle('hidden', !runs);
  const title = document.getElementById('pipe-runs-title');
  if (title && runs) title.textContent = activePipe?.name || 'Runs';
}

function renderPipeRunList() {
  const list = document.getElementById('pipe-run-list');
  if (!list) return;
  if (!pipeRuns.length) {
    list.innerHTML = '<div class="pipe-empty-hint">No runs yet. Click ▶ Run to start.</div>';
    return;
  }
  list.innerHTML = pipeRuns.map(r => {
    const live     = pipeRunning && r.id === pipeCurrentRunId;
    const finished = !['running', 'pending'].includes(r.status);
    return `
    <div class="pipe-run-item${r.id === pipeViewedRunId ? ' active' : ''}" data-run-id="${r.id}" title="${r.status.replace(/_/g, ' ')}">
      <span class="pipe-run-dot run-dot-${r.status}"></span>
      <span class="pipe-run-name">${live ? '● Live run' : escHtml(runLabel(r))}</span>
      ${r.userFeedback ? `<span class="run-history-fb" title="${escHtml(r.userFeedback)}">⟲</span>` : ''}
      ${finished ? `<button class="pipe-run-fb" data-run-id="${r.id}" title="Send feedback — re-runs all agents + PM with it">⟲</button>` : ''}
      <button class="pipe-run-del" data-run-id="${r.id}" title="Delete this run">×</button>
    </div>`;
  }).join('');
  list.querySelectorAll('.pipe-run-item').forEach(row =>
    row.addEventListener('click', e => {
      if (e.target.closest('.pipe-run-fb, .pipe-run-del')) return;
      viewPipeRun(row.dataset.runId);
    })
  );
  list.querySelectorAll('.pipe-run-fb').forEach(btn =>
    btn.addEventListener('click', () => {
      const text = prompt('Feedback on this run — the whole pipeline re-runs from the start block with it:');
      if (text?.trim()) submitRunFeedback(btn.dataset.runId, text);
    })
  );
  list.querySelectorAll('.pipe-run-del').forEach(btn =>
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this run?')) return;
      await api('DELETE', `/api/pipeline-runs/${btn.dataset.runId}`);
      if (pipeViewedRunId === btn.dataset.runId) pipeViewedRunId = null;
      refreshPipeRuns();
    })
  );
}

function viewPipeRun(runId) {
  // Replaying another run mid-flight would clobber the live canvas state
  if (pipeRunning) {
    if (runId === pipeCurrentRunId) setPipeViewMode('run');
    return;
  }
  loadRunReplay(runId);
}

// Static run bar while replaying a finished run — shows which run is on screen
function showViewedRunBar() {
  if (pipeRunning) return;
  const bar = document.getElementById('pipe-run-bar');
  if (!bar) return;
  const run = pipeRuns.find(r => r.id === pipeViewedRunId);
  if (!run || pipeViewMode !== 'run') { bar.classList.add('hidden'); return; }
  const total = activePipe?.steps?.length ?? 0;
  const done  = (pipeRunData || []).filter(sr => ['done', 'reused'].includes(sr.status)).length;
  bar.classList.remove('hidden');
  document.getElementById('pipe-run-bar-name').textContent     = runLabel(run);
  document.getElementById('pipe-run-bar-progress').textContent = `${done} / ${total} steps`;
  document.getElementById('pipe-run-bar-phase').textContent    = `· ${run.status.replace(/_/g, ' ')}`;
  document.getElementById('pipe-run-bar-step').textContent     = '';
  document.getElementById('pipe-run-bar-elapsed').textContent  = '';
}

// ── Step CRUD ─────────────────────────────────────────────────────────────────

async function addPipeStep() {
  if (!activePipe) return;
  const r = await api('POST', `/api/pipelines/${activePipe.id}/steps`, {
    name: `Step ${(activePipe.steps?.length || 0) + 1}`, task: '',
    handoverFields: [], qualityCriteria: [],
  });
  if (!r?.id) return;
  activePipe = await api('GET', `/api/pipelines/${activePipe.id}`);
  const newStep = activePipe.steps[activePipe.steps.length - 1];
  const prev    = activePipe.steps[activePipe.steps.length - 2];
  const layout  = { ...(activePipe.layout || {}) };
  layout[newStep.id] = prev && layout[prev.id]
    ? { x: layout[prev.id].x + 300, y: layout[prev.id].y }
    : { x: 80 + (activePipe.steps.length - 1) * 300, y: 160 };
  activePipe.layout = layout;
  await api('PUT', `/api/pipelines/${activePipe.id}`, activePipe);
  renderPipeCanvas();
  openPipeDetail(newStep.id);
}

async function deletePipeStep(stepId) {
  if (!activePipe || !confirm('Delete this step?')) return;
  await api('DELETE', `/api/pipelines/${activePipe.id}/steps/${stepId}`);
  const layout = { ...(activePipe.layout || {}) };
  delete layout[stepId];
  activePipe.layout = layout;
  await api('PUT', `/api/pipelines/${activePipe.id}`, activePipe);
  activePipe = await api('GET', `/api/pipelines/${activePipe.id}`);
  if (pipeDetailId === stepId) closePipeDetail();
  renderPipeCanvas();
}

async function savePipeStep(step) {
  await api('PUT', `/api/pipelines/${activePipe.id}/steps/${step.id}`, step);
  const i = activePipe.steps.findIndex(s => s.id === step.id);
  if (i !== -1) activePipe.steps[i] = { ...activePipe.steps[i], ...step };
  renderPipeCanvas();
}

async function savePipeline(updates) {
  Object.assign(activePipe, updates);
  await api('PUT', `/api/pipelines/${activePipe.id}`, activePipe);
  document.getElementById('pipe-name-label').textContent = activePipe.name;
  renderPipeList();
  renderPipeCanvas();
}

// ── Canvas engine ─────────────────────────────────────────────────────────────

function initPipeCanvas() {
  const wrap = document.getElementById('pipe-canvas-wrap');
  if (!wrap || wrap._pipeInit) return;
  wrap._pipeInit = true;

  wrap.addEventListener('wheel', e => {
    e.preventDefault();
    const f  = e.deltaY < 0 ? 1.1 : 0.909;
    const ns = Math.min(2.5, Math.max(0.15, pipeCanvas.scale * f));
    const rect = wrap.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    pipeCanvas.x = mx - (mx - pipeCanvas.x) * (ns / pipeCanvas.scale);
    pipeCanvas.y = my - (my - pipeCanvas.y) * (ns / pipeCanvas.scale);
    pipeCanvas.scale = ns;
    applyPipeXform();
  }, { passive: false });

  let pan = null;
  wrap.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    const ok = e.target === wrap || ['pipe-canvas','pipe-nodes','pipe-svg'].includes(e.target.id)
               || e.target.tagName === 'svg' || e.target.tagName === 'SVG';
    if (!ok) return;
    pan = { ox: e.clientX - pipeCanvas.x, oy: e.clientY - pipeCanvas.y };
    wrap.style.cursor = 'grabbing';
  });
  document.addEventListener('mousemove', e => {
    if (!pan) return;
    pipeCanvas.x = e.clientX - pan.ox;
    pipeCanvas.y = e.clientY - pan.oy;
    applyPipeXform();
  });
  document.addEventListener('mouseup', () => {
    if (pan) { pan = null; const wrap = document.getElementById('pipe-canvas-wrap'); if (wrap) wrap.style.cursor = ''; }
  });
}

function applyPipeXform() {
  const c = document.getElementById('pipe-canvas');
  if (c) c.style.transform = `translate(${pipeCanvas.x}px,${pipeCanvas.y}px) scale(${pipeCanvas.scale})`;
}

function fitPipeCanvas() {
  if (!activePipe?.steps?.length) return;
  const wrap = document.getElementById('pipe-canvas-wrap');
  if (!wrap) return;
  const rect = wrap.getBoundingClientRect();
  const layout = activePipe.layout || {};
  const xs = activePipe.steps.map(s => layout[s.id]?.x ?? 80);
  const ys = activePipe.steps.map(s => layout[s.id]?.y ?? 160);
  const pad = 80;
  const x0 = Math.min(...xs) - pad, y0 = Math.min(...ys) - pad;
  const x1 = Math.max(...xs) + STEP_W + pad, y1 = Math.max(...ys) + STEP_H + 160 + pad;
  pipeCanvas.scale = Math.min(1.4, Math.max(0.2, Math.min(rect.width / (x1-x0), rect.height / (y1-y0)) * 0.88));
  pipeCanvas.x = (rect.width  - (x1-x0) * pipeCanvas.scale) / 2 - x0 * pipeCanvas.scale;
  pipeCanvas.y = (rect.height - (y1-y0) * pipeCanvas.scale) / 2 - y0 * pipeCanvas.scale;
  applyPipeXform();
}

function clearPipeCanvas() {
  const n = document.getElementById('pipe-nodes');
  const s = document.getElementById('pipe-svg');
  if (n) n.innerHTML = '';
  if (s) [...s.querySelectorAll('path')].forEach(e => e.remove());
  pipeNodes = {};
}

// ── Nodes ─────────────────────────────────────────────────────────────────────

function renderPipeCanvas() {
  const isDynamic = activePipe?.mode === 'dynamic';
  document.getElementById('pipe-canvas-wrap')?.classList.toggle('hidden', isDynamic);
  document.getElementById('pipe-roster-view')?.classList.toggle('hidden', !isDynamic || pipeViewMode !== 'edit');
  document.getElementById('pipe-turn-feed')?.classList.toggle('hidden', !isDynamic || pipeViewMode !== 'run');
  if (isDynamic) {
    clearPipeCanvas();
    if (pipeViewMode === 'edit') renderPipeRosterView(); else renderTurnFeed();
    return;
  }
  document.getElementById('pipe-canvas-wrap')?.classList.remove('hidden');
  clearPipeCanvas();
  if (!activePipe) return;
  const layout = activePipe.layout || {};
  const steps  = activePipe.steps  || [];
  const nodesEl = document.getElementById('pipe-nodes');

  steps.forEach((s, i) => {
    if (!layout[s.id]) layout[s.id] = { x: 80 + i * 300, y: 160 };
  });
  if (steps.length && !layout['__pm__']) {
    const cx = steps.reduce((a, s) => a + (layout[s.id]?.x ?? 80), 0) / steps.length;
    layout['__pm__'] = { x: cx, y: 360 };
  }

  steps.forEach(step => {
    const pos  = layout[step.id];
    const node = buildStepNode(step, pos);
    nodesEl.appendChild(node);
    pipeNodes[step.id] = { el: node, x: pos.x, y: pos.y };
  });

  if (steps.length) {
    const pmPos = layout['__pm__'] || { x: 300, y: 360 };
    const pm    = buildPmNode(pmPos);
    nodesEl.appendChild(pm);
    pipeNodes['__pm__'] = { el: pm, x: pmPos.x, y: pmPos.y };
  }

  if (steps.length && activePipe.feedbackLoop !== false) {
    const last  = steps[steps.length - 1];
    const fbPos = layout['__feedback__'] ||
      { x: (layout[last.id]?.x ?? 80) + 300, y: layout[last.id]?.y ?? 160 };
    const fb = buildFeedbackNode(fbPos);
    nodesEl.appendChild(fb);
    pipeNodes['__feedback__'] = { el: fb, x: fbPos.x, y: fbPos.y };
  }

  drawArrows();
}

// ── Dynamic pipeline views ───────────────────────────────────────────────────

function renderPipeRosterView() {
  const el = document.getElementById('pipe-roster-view');
  if (!el || !activePipe) return;
  const roster = (activePipe.roster || []).map(id => agents.find(a => a.id === id)).filter(Boolean);
  el.innerHTML = roster.length ? `
    <div class="pipe-empty-hint">Dynamic pipeline — an orchestrator decides which roster agent acts each turn. Add or remove roster agents in ⚙ Pipeline settings; click a card below to edit that agent's role in the Agents tab.</div>
    <div class="roster-cards">${roster.map(a => `
      <div class="roster-card" data-agent-id="${a.id}" title="Edit ${escHtml(a.name)} in the Agents tab">
        <div class="roster-card-name">${escHtml(a.name)}</div>
        <div class="roster-card-role">${escHtml(a.role || '(no role set — click to set it)')}</div>
        ${a.agentGoal ? `<div class="roster-card-goal">${escHtml(a.agentGoal)}</div>` : ''}
      </div>`).join('')}</div>`
    : '<div class="pipe-empty-hint">No agents in the roster yet. Open ⚙ Pipeline settings to add some.</div>';
  el.querySelectorAll('.roster-card').forEach(card => {
    card.addEventListener('click', () => openAgentInEditor(card.dataset.agentId));
  });
}

function openAgentInEditor(agentId) {
  activeAgentId = agentId;
  switchSection('agents');
  renderAgentEditor(agents.find(a => a.id === agentId) || null);
}

function turnCardId(i) { return `turn-card-${i}`; }

function buildTurnCardHtml(t) {
  const actionIcon = { invoke: '▶', verify: '◈', done: '✓', fail: '✗' }[t.action] || '•';
  const verifyBadge = t.verifyStatus
    ? `<span class="status-pill status-pill-${t.verifyStatus === 'passed' ? 'pass' : 'failed'}">${escHtml(t.verifyStatus)}${t.tier ? ` · tier ${t.tier}` : ''}</span>` : '';
  const runningBadge = t.status === 'running' ? '<span class="status-pill status-pill-running">running</span>' : '';
  return `
    <div class="turn-card-hdr">
      <span class="turn-card-idx">#${t.turnIndex + 1}</span>
      <span class="turn-card-action">${actionIcon} ${escHtml(t.action)}</span>
      ${t.agentName ? `<span class="turn-card-agent">${escHtml(t.agentName)}</span>` : ''}
      ${verifyBadge}${runningBadge}
    </div>
    ${t.reasoning ? `<div class="turn-card-reasoning">${escHtml(t.reasoning)}</div>` : ''}
    ${t.instructions ? `<div class="turn-card-instructions"><span class="turn-card-label">Instructions</span>${escHtml(t.instructions)}</div>` : ''}
    <div class="turn-card-output" id="turn-out-${t.turnIndex}">${t.output ? marked.parse(t.output) : ''}</div>
    ${t.workspaceDiff ? `<div class="turn-card-diff-wrap"><span class="turn-card-label">Workspace diff</span><pre class="turn-card-diff">${escHtml(t.workspaceDiff)}</pre></div>` : ''}
  `;
}

function renderTurnFeed() {
  const el = document.getElementById('pipe-turn-feed');
  if (!el) return;
  const live = (pipeTurnData || []).filter(Boolean);
  el.innerHTML = live.length
    ? live.map(t => `<div class="turn-card action-${t.action}${t.superseded ? ' superseded' : ''}" id="${turnCardId(t.turnIndex)}">${buildTurnCardHtml(t)}</div>`).join('')
    : '<div class="pipe-empty-hint">No turns yet. Click ▶ Run to start.</div>';
  logAutoScroll('pipe-turn-feed');
}

function appendTurnCard(t) {
  const feed = document.getElementById('pipe-turn-feed');
  if (!feed) return;
  feed.querySelector('.pipe-empty-hint')?.remove();
  const div = document.createElement('div');
  div.className = `turn-card action-${t.action}`;
  div.id = turnCardId(t.turnIndex);
  div.innerHTML = buildTurnCardHtml(t);
  feed.appendChild(div);
  logAutoScroll('pipe-turn-feed');
}

function updateTurnCard(turnIndex) {
  const t = pipeTurnData?.[turnIndex];
  const card = document.getElementById(turnCardId(turnIndex));
  if (!t || !card) return;
  card.className = `turn-card action-${t.action}${t.superseded ? ' superseded' : ''}`;
  card.innerHTML = buildTurnCardHtml(t);
}

function appendTurnFeedNote(text) {
  const feed = document.getElementById('pipe-turn-feed');
  if (!feed) return;
  feed.querySelector('.pipe-empty-hint')?.remove();
  const div = document.createElement('div');
  div.className = 'turn-feed-note';
  div.textContent = text;
  feed.appendChild(div);
  logAutoScroll('pipe-turn-feed');
}

function statusLabel(status) {
  return { idle:'○', pending:'○', running:'◉', reviewing:'⟳', done:'✓', pass:'✓', fail:'✗', failed:'✗', retry:'↻', paused:'⏸', skipped:'→' }[status] || '○';
}

function buildStepNode(step, pos) {
  const sr     = pipeViewMode === 'run' ? pipeRunData?.find(r => r.stepIndex === step.stepIndex) : null;
  const status = sr?.status || 'idle';
  const div    = document.createElement('div');
  div.className = `pipe-node status-node-${status}`;
  div.dataset.id = step.id;
  div.style.cssText = `width:${STEP_W}px`;
  placeNode(div, pos.x, pos.y);
  div.innerHTML = `
    <div class="pipe-node-hdr">
      <span class="pipe-node-idx">${step.stepIndex + 1}</span>
      <span class="pipe-node-title">${escHtml(step.name || 'Unnamed')}</span>
      <span class="pipe-node-badge status-badge-${status}" title="${status}">${statusLabel(status)}</span>
    </div>
    <div class="pipe-node-agent">${step.agentName ? `<span class="agent-dot">●</span> ${escHtml(step.agentName)}` : '<span class="pipe-node-dim">— no agent —</span>'}</div>
    <div class="pipe-node-task">${escHtml((step.task || '(no task)').slice(0, 88))}${(step.task||'').length > 88 ? '…' : ''}</div>
    <div class="pipe-node-footer">
      <span class="pipe-node-chips">${step.handoverFields?.length || 0} fields · ${step.qualityCriteria?.length || 0} criteria</span>
      ${pipeViewMode === 'edit' ? '<button class="pipe-node-del" title="Delete step">×</button>' : ''}
    </div>`;
  div.querySelector('.pipe-node-del')?.addEventListener('click', e => { e.stopPropagation(); deletePipeStep(step.id); });
  div.addEventListener('click', e => { if (!e.target.classList.contains('pipe-node-del')) openPipeDetail(step.id); });
  makeNodeDraggable(div, step.id);
  return div;
}

function buildPmNode(pos) {
  const a = agents.find(a => a.id === activePipe.pmAgentId);
  const label = a?.name || activePipe.pmModel || 'No PM configured';

  let reviewHtml = '';
  if (pipeViewMode === 'run' && pipeRunData?.length) {
    const reviewed = pipeRunData.filter(sr => sr.qaVerdict);
    if (reviewed.length) {
      const last = reviewed[reviewed.length - 1];
      const icon = last.qaVerdict === 'pass' ? '✓' : '✗';
      const text = last.qaVerdict === 'pass' ? (last.pmNotes || 'Passed') : (last.qaReason || 'Failed');
      reviewHtml = `<div class="pipe-node-pm-review pm-review-${last.qaVerdict}">${escHtml(icon + ' ' + text)}</div>`;
    }
  }

  const div = document.createElement('div');
  div.className = 'pipe-node pipe-node-pm';
  div.dataset.id = '__pm__';
  div.style.cssText = `width:${PM_W}px`;
  placeNode(div, pos.x, pos.y);
  div.innerHTML = `
    <div class="pipe-node-hdr">
      <span class="pipe-node-pm-icon">◈</span>
      <span class="pipe-node-title">PM Overseer</span>
    </div>
    <div class="pipe-node-agent">${escHtml(label)}</div>
    ${reviewHtml}
    <div class="pipe-node-footer">
      <span>${activePipe.pauseOnFail ? '⏸ Pause on fail' : '→ Continue on fail'}</span>
    </div>`;
  div.addEventListener('click', () => openPipeDetail('settings'));
  makeNodeDraggable(div, '__pm__');
  return div;
}

function updatePmNodeReview(verdict, text) {
  const pmEl = pipeNodes['__pm__']?.el;
  if (!pmEl) return;
  let reviewEl = pmEl.querySelector('.pipe-node-pm-review');
  if (!reviewEl) {
    reviewEl = document.createElement('div');
    const footer = pmEl.querySelector('.pipe-node-footer');
    pmEl.insertBefore(reviewEl, footer);
  }
  const icon = verdict === 'pass' ? '✓' : '✗';
  reviewEl.className = `pipe-node-pm-review pm-review-${verdict}`;
  reviewEl.textContent = `${icon} ${text}`;
}

function buildFeedbackNode(pos) {
  const awaiting = !!pipeAwaitingRunId;
  const div = document.createElement('div');
  div.className = `pipe-node pipe-node-feedback${awaiting ? ' feedback-awaiting' : ''}`;
  div.dataset.id = '__feedback__';
  div.style.cssText = `width:${PM_W}px`;
  placeNode(div, pos.x, pos.y);
  div.innerHTML = `
    <div class="pipe-node-hdr">
      <span class="pipe-node-fb-icon">⟲</span>
      <span class="pipe-node-title">Feedback gate</span>
    </div>
    <div class="pipe-node-agent">You — review &amp; loop to start</div>
    <div class="pipe-node-fb-status">${awaiting ? '⏸ awaiting your feedback' : ''}</div>
    <div class="pipe-node-footer">
      <span>⟲ Re-runs all agents + PM</span>
    </div>`;
  div.addEventListener('click', () => openPipeDetail('__feedback__'));
  makeNodeDraggable(div, '__feedback__');
  return div;
}

function setFeedbackNodeStatus(status) {
  const el = pipeNodes['__feedback__']?.el;
  if (!el) return;
  el.classList.toggle('feedback-awaiting', status === 'awaiting');
  const badge = el.querySelector('.pipe-node-fb-status');
  if (badge) badge.textContent =
    status === 'awaiting' ? '⏸ awaiting your feedback' :
    status === 'done'     ? '✓ approved' : '';
}

function makeNodeDraggable(el, nodeId) {
  let drag = null;
  el.addEventListener('mousedown', e => {
    if (e.target.classList.contains('pipe-node-del') || e.button !== 0) return;
    const n = pipeNodes[nodeId];
    drag = { sx: e.clientX, sy: e.clientY, sl: n?.x ?? 0, st: n?.y ?? 0 };
    el.classList.add('dragging');
    e.stopPropagation();
  });
  document.addEventListener('mousemove', e => {
    if (!drag) return;
    const nx = drag.sl + (e.clientX - drag.sx) / pipeCanvas.scale;
    const ny = drag.st + (e.clientY - drag.sy) / pipeCanvas.scale;
    placeNode(el, nx, ny);
    if (pipeNodes[nodeId]) { pipeNodes[nodeId].x = nx; pipeNodes[nodeId].y = ny; }
    drawArrows();
  });
  document.addEventListener('mouseup', () => {
    if (!drag) return;
    drag = null;
    el.classList.remove('dragging');
    if (activePipe) {
      const layout = activePipe.layout || {};
      const n = pipeNodes[nodeId];
      layout[nodeId] = { x: Math.round(n?.x ?? 0), y: Math.round(n?.y ?? 0) };
      activePipe.layout = layout;
      api('PUT', `/api/pipelines/${activePipe.id}`, activePipe).catch(() => {});
    }
  });
}

function nodePt(id, side) {
  const n = pipeNodes[id];
  if (!n) return { x: 0, y: 0 };
  const small = id === '__pm__' || id === '__feedback__';
  const w = small ? PM_W : STEP_W;
  const h = small ? PM_H : STEP_H;
  // depth is a zoom, so the box scales from its top-left corner;
  // anchor arrows to the zoomed edges
  const s  = parseFloat(n.el?.style.getPropertyValue('--depth')) || 1;
  const sw = w * s, sh = h * s;
  return {
    right:  { x: n.x + sw,   y: n.y + sh/2 },
    left:   { x: n.x,        y: n.y + sh/2 },
    bottom: { x: n.x + sw/2, y: n.y + sh },
    top:    { x: n.x + sw/2, y: n.y },
  }[side] || { x: n.x + sw/2, y: n.y + sh/2 };
}

function drawArrows() {
  const svg = document.getElementById('pipe-svg');
  if (!svg) return;
  [...svg.querySelectorAll('path')].forEach(e => e.remove());
  const steps = activePipe?.steps || [];

  for (let i = 0; i < steps.length - 1; i++) {
    const a = nodePt(steps[i].id, 'right');
    const b = nodePt(steps[i+1].id, 'left');
    const mx = (a.x + b.x) / 2;
    addPath(svg, `M${a.x},${a.y} C${mx},${a.y} ${mx},${b.y} ${b.x},${b.y}`, 'pipe-arrow', 'url(#arrow-head)');
  }

  if (pipeNodes['__pm__']) {
    steps.forEach(step => {
      const a = nodePt(step.id, 'bottom');
      const b = nodePt('__pm__', 'top');
      addPath(svg, `M${a.x},${a.y} C${a.x},${a.y+50} ${b.x},${b.y-50} ${b.x},${b.y}`, 'pipe-arrow pipe-arrow-pm', 'url(#arrow-head-pm)');
    });
  }

  if (pipeNodes['__feedback__'] && steps.length) {
    // Last step → feedback gate
    const a  = nodePt(steps[steps.length - 1].id, 'right');
    const b  = nodePt('__feedback__', 'left');
    const mx = (a.x + b.x) / 2;
    addPath(svg, `M${a.x},${a.y} C${mx},${a.y} ${mx},${b.y} ${b.x},${b.y}`, 'pipe-arrow', 'url(#arrow-head)');
    // Feedback gate → start block (the user-feedback loop)
    const f    = nodePt('__feedback__', 'top');
    const s0   = nodePt(steps[0].id, 'top');
    const lift = Math.min(f.y, s0.y) - 110;
    addPath(svg, `M${f.x},${f.y} C${f.x},${lift} ${s0.x},${lift} ${s0.x},${s0.y}`, 'pipe-arrow pipe-arrow-loop', 'url(#arrow-head)');
  }
}

function addPath(svg, d, cls, marker) {
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d); p.setAttribute('class', cls);
  if (marker) p.setAttribute('marker-end', marker);
  svg.appendChild(p);
}

function setNodeStatus(stepIndex, status) {
  const sr = pipeRunData?.find(r => r.stepIndex === stepIndex);
  if (sr) sr.status = status;
  if (pipeViewMode !== 'run') return;  // recorded above; canvas re-renders on mode flip
  const step = activePipe?.steps?.find(s => s.stepIndex === stepIndex);
  if (!step) return;
  const node = pipeNodes[step.id]?.el;
  if (!node) return;
  node.className = `pipe-node status-node-${status}`;
  const badge = node.querySelector('.pipe-node-badge');
  if (badge) { badge.className = `pipe-node-badge status-badge-${status}`; badge.textContent = statusLabel(status); }
}

// ── Detail panel ──────────────────────────────────────────────────────────────

function openPipeDetail(id) {
  pipeDetailId = id;
  const panel = document.getElementById('pipe-detail');
  const title = document.getElementById('pipe-detail-title');
  const body  = document.getElementById('pipe-detail-body');
  if (!panel) return;
  panel.classList.remove('hidden');

  if (id === 'settings') {
    title.textContent = 'Pipeline settings';
    body.innerHTML = buildPipeSettingsHtml();
    bindPipeSettings();
  } else if (id === '__feedback__') {
    title.textContent = 'Feedback gate';
    body.innerHTML = buildFeedbackDetailHtml();
    bindFeedbackDetail();
  } else {
    const step = activePipe?.steps?.find(s => s.id === id);
    if (!step) return;
    title.textContent = `Step ${step.stepIndex + 1}`;
    if (pipeViewMode === 'run') {
      const sr = pipeRunData?.find(r => r.stepIndex === step.stepIndex);
      body.innerHTML = buildStepRunHtml(step, sr);
    } else {
      body.innerHTML = buildStepEditHtml(step);
      bindStepEdit(step);
    }
  }
}

function closePipeDetail() {
  pipeDetailId = null;
  document.getElementById('pipe-detail')?.classList.add('hidden');
}

function buildPipeSettingsHtml() {
  const p = activePipe;
  const agOpts = agents.map(a => `<option value="${a.id}"${a.id===p.pmAgentId?' selected':''}>${escHtml(a.name)}</option>`).join('');
  const mdOpts = modelOptionsHtml(p.pmModel);
  const mode = p.mode || 'fixed';
  const rosterIds = new Set(p.roster || []);
  const rosterHtml = agents.length ? agents.map(a => `
      <label class="roster-pick-row">
        <input type="checkbox" value="${a.id}"${rosterIds.has(a.id) ? ' checked' : ''}>
        ${escHtml(a.name)}${a.role ? ` <span class="label-hint">(${escHtml(a.role)})</span>` : ''}
      </label>`).join('')
    : '<div class="label-hint">No agents yet — create some in the Agents tab first.</div>';

  return `<div class="detail-form">
    <div class="detail-field"><label>Name</label><input id="pd-name" value="${escHtml(p.name)}"></div>
    <div class="detail-field"><label>Goal / description</label><textarea id="pd-goal" rows="3">${escHtml(p.goal)}</textarea></div>
    <div class="detail-field"><label>Mode</label>
      <select id="pd-mode">
        <option value="fixed"${mode==='fixed'?' selected':''}>Fixed — authored step sequence</option>
        <option value="dynamic"${mode==='dynamic'?' selected':''}>Dynamic — orchestrator decides each turn</option>
      </select>
    </div>
    <div class="detail-field"><label>PM Agent <span class="label-hint">${mode==='dynamic'?'the orchestrator\'s own brain — leave unset to fall back to the default model' : 'reviews each step; leave unset to pick a model directly below'}</span></label><select id="pd-pm-agent"><option value="">— model only —</option>${agOpts}</select></div>
    <div class="detail-field"><label>PM Model</label><select id="pd-pm-model"><option value="">— pick model —</option>${mdOpts}</select></div>
    <div id="pd-fixed-fields" style="display:${mode==='fixed'?'block':'none'}">
      <div class="detail-field toggle-field"><label>Pause on QA fail</label><input type="checkbox" id="pd-pause"${p.pauseOnFail?' checked':''}></div>
    </div>
    <div id="pd-dynamic-fields" style="display:${mode==='dynamic'?'block':'none'}">
      <div class="detail-field">
        <label>Roster <span class="label-hint">agents the orchestrator may invoke</span></label>
        <div class="roster-picker" id="pd-roster">${rosterHtml}</div>
      </div>
      <div class="detail-field">
        <label>Verify command <span class="label-hint">optional — a real shell command; empty falls back to a QA-role roster agent, then a self-check</span></label>
        <input id="pd-verify-cmd" value="${escHtml(p.verifyCommand || '')}" placeholder="e.g. npm test">
      </div>
      <div class="detail-field">
        <label>Work directory <span class="label-hint">where the roster's file/shell tools operate — blank auto-fills an isolated subdir on save</span></label>
        <input id="pd-work-dir" value="${escHtml(p.workDir || '')}" placeholder="auto-generated on first save">
      </div>
      <details class="editor-details">
        <summary>Advanced</summary>
        <div class="detail-field"><label>Max turns</label><input type="number" id="pd-max-turns" value="${p.maxTurns || 20}" min="1" max="200" style="width:100px"></div>
      </details>
    </div>
    <div class="detail-actions">
      <button id="pd-save" class="btn-primary">Save</button>
      <button id="pd-del" class="btn-danger">Delete pipeline</button>
    </div>
  </div>`;
}

function bindPipeSettings() {
  document.getElementById('pd-mode')?.addEventListener('change', e => {
    const dyn = e.target.value === 'dynamic';
    document.getElementById('pd-fixed-fields').style.display = dyn ? 'none' : 'block';
    document.getElementById('pd-dynamic-fields').style.display = dyn ? 'block' : 'none';
  });
  document.getElementById('pd-save')?.addEventListener('click', async () => {
    const mode = document.getElementById('pd-mode').value;
    const updates = {
      name: document.getElementById('pd-name').value.trim() || 'Pipeline',
      goal: document.getElementById('pd-goal').value,
      mode,
      pmAgentId: document.getElementById('pd-pm-agent').value || null,
      pmModel:   document.getElementById('pd-pm-model').value,
    };
    if (mode === 'fixed') {
      updates.pauseOnFail = document.getElementById('pd-pause').checked;
    } else {
      updates.roster       = [...document.querySelectorAll('#pd-roster input:checked')].map(el => el.value);
      updates.verifyCommand = document.getElementById('pd-verify-cmd').value.trim();
      updates.maxTurns      = parseInt(document.getElementById('pd-max-turns').value, 10) || 20;
      let workDir = document.getElementById('pd-work-dir').value.trim();
      if (!workDir) workDir = await resolveDefaultWorkDir(activePipe.id);
      updates.workDir = workDir;
    }
    await savePipeline(updates);
  });
  document.getElementById('pd-del')?.addEventListener('click', () => deletePipeline(activePipe.id));
}

// Dynamic pipelines not created from an open Code session default to an isolated
// subdir under the global workspace root, so ad hoc/Pipelines-tab pipelines can't
// collide with each other or with whatever the Code editor has open.
// Same rule as the worker's pipeline_work_root: <pipelines folder>/<name as a folder name>/,
// where the pipelines folder is Settings > Pipelines, else <code root>/pipelines.
function pipelineFolderName(name, id) {
  return (name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || `pipeline-${id}`;
}
async function resolveDefaultWorkDir(pipelineId) {
  let base = (settings.pipelinesFolder || '').replace(/\/+$/, '');
  if (!base) {
    const session = await api('GET', '/api/code-session').catch(() => null);
    const root = (session?.root_path || '').replace(/\/+$/, '');
    if (!root) return '';
    base = `${root}/pipelines`;
  }
  const p = pipelines.find(x => x.id === pipelineId) || (activePipe?.id === pipelineId ? activePipe : null);
  return `${base}/${pipelineFolderName(p?.name, pipelineId)}/`;
}

// The run feedback applies to: the one parked at the gate, else the viewed run,
// else the latest finished run — so the gate is usable for any old run too
function feedbackTargetRun() {
  if (pipeRunning) return null;
  const finished = r => r && !['running', 'pending'].includes(r.status);
  const byId = id => pipeRuns.find(r => r.id === id);
  return [byId(pipeAwaitingRunId), byId(pipeViewedRunId), pipeRuns.find(finished)].find(finished) || null;
}

function buildFeedbackDetailHtml() {
  const target = feedbackTargetRun();
  const formHtml = target ? `
    <div class="detail-field">
      <label>Your feedback on ${escHtml(runLabel(target))} <span class="label-hint">all agents + the PM re-run from the start block with it</span></label>
      <textarea id="fd-text" rows="4" placeholder="What should change? e.g. the export link is broken — fix it"></textarea>
    </div>
    <div class="detail-actions">
      <button id="fd-send" class="btn-primary">⟲ Send &amp; re-run</button>
      ${target.status === 'awaiting_feedback' ? '<button id="fd-approve">✓ Approve run</button>' : ''}
    </div>` : `
    <div class="detail-run-empty">${pipeRunning
      ? 'Run in progress — feedback opens when it finishes.'
      : 'No finished runs yet. After a run finishes you can send feedback here.'}</div>`;
  return `<div class="detail-form">
    <div class="detail-field">
      <p class="label-hint">After each run the pipeline parks here. Send feedback to loop the whole
      pipe back to the start block — every agent revises its previous output and the PM
      reviews against your feedback — or approve to close the loop.</p>
    </div>
    ${formHtml}
    <div class="detail-field toggle-field"><label>Feedback gate enabled</label><input type="checkbox" id="fd-enabled"${activePipe?.feedbackLoop !== false ? ' checked' : ''}></div>
    <div class="detail-actions"><button id="fd-save" class="btn-primary">Save</button></div>
  </div>`;
}

function bindFeedbackDetail() {
  const target = feedbackTargetRun();
  document.getElementById('fd-send')?.addEventListener('click', () => {
    submitRunFeedback(target?.id, document.getElementById('fd-text')?.value);
  });
  document.getElementById('fd-approve')?.addEventListener('click', () => approveRun(target?.id));
  document.getElementById('fd-save')?.addEventListener('click', async () => {
    await savePipeline({ feedbackLoop: document.getElementById('fd-enabled').checked });
    closePipeDetail();
  });
}

async function submitRunFeedback(runId, text, formEl) {
  text = (text || '').trim();
  if (!runId) return;
  if (!text) { alert('Write what should change first.'); return; }
  let r;
  try {
    const resp = await fetch(`/api/pipeline-runs/${runId}/feedback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ feedback: text }),
    });
    r = await resp.json().catch(() => ({}));
  } catch (e) {
    alert('Could not start the revision run: ' + e.message);
    return;
  }
  if (!r?.jobId) { alert(r?.error || 'Could not start the revision run'); return; }
  formEl?.remove();
  pipeAwaitingRunId = null;
  closePipeDetail();
  refreshPipeRuns();
  maybeReconnectRunningJob();
}

async function approveRun(runId, formEl) {
  if (!runId) return;
  await api('POST', `/api/pipeline-runs/${runId}/approve`);
  formEl?.remove();
  pipeAwaitingRunId = null;
  setFeedbackNodeStatus('done');
  if (activePipe?.mode === 'dynamic') appendTurnFeedNote('✓ Approved — feedback loop closed');
  else appendThinkEntry('think-run-done', '✓ Approved — feedback loop closed');
  closePipeDetail();
  refreshPipeRuns();
}

const TIER_OPTIONS = ['local', 'fast', 'smart', 'powerful', 'auto'];
const TIER_LABELS  = { local: 'Local (Ollama)', fast: 'Fast (Haiku)', smart: 'Smart (Sonnet)', powerful: 'Powerful (Opus)', auto: 'Auto (by size)' };

function buildStepEditHtml(step) {
  const agOpts   = agents.map(a => `<option value="${a.id}"${a.id===step.agentId?' selected':''}>${escHtml(a.name)}</option>`).join('');
  const tierOpts = TIER_OPTIONS.map(t => `<option value="${t}"${(step.modelTier||'local')===t?' selected':''}>${TIER_LABELS[t]}</option>`).join('');
  const lc = step.loopConfig || {};
  const lcMax  = lc.maxIterations || lc.maxDepth || 5;
  const lcSent = lc.sentinel ?? lc.stopCondition ?? '';
  const lcBack = lc.backToStep ?? step.stepIndex;
  const backOpts = (activePipe?.steps || [])
    .filter(s => s.stepIndex <= step.stepIndex)
    .map(s => `<option value="${s.stepIndex}"${s.stepIndex === lcBack ? ' selected' : ''}>` +
              `Step ${s.stepIndex + 1}: ${escHtml(s.name)}${s.stepIndex === step.stepIndex ? ' (this step)' : ''}</option>`)
    .join('');
  return `<div class="detail-form">
    <div class="detail-field"><label>Step name</label><input id="sd-name" value="${escHtml(step.name)}"></div>
    <div class="detail-field"><label>Agent</label><select id="sd-agent"><option value="">— no agent —</option>${agOpts}</select></div>
    <div class="detail-field"><label>Model tier</label><select id="sd-tier">${tierOpts}</select></div>
    <div class="detail-field"><label>Task</label><textarea id="sd-task" rows="4">${escHtml(step.task)}</textarea></div>
    <div class="detail-field"><label>Agent input <span class="label-hint">optional — injected as context when step runs</span></label><textarea id="sd-input" rows="3">${escHtml(step.agentInput || '')}</textarea></div>
    <div class="detail-field">
      <label>Quality criteria <span class="label-hint">PM checks these after each attempt</span></label>
      <div class="tag-input" id="sd-qc-tags"></div>
      <input id="sd-qc-input" placeholder="Type criterion, press Enter…">
    </div>
    <div class="detail-field">
      <label class="loop-label">
        <input type="checkbox" id="sd-loop-enabled"${lc.enabled?' checked':''}> Enable refinement loop
        <span class="label-hint">PM reviews each pass and decides done / iterate; loop re-runs from the chosen step</span>
      </label>
    </div>
    <div id="sd-loop-fields" style="display:${lc.enabled?'block':'none'}">
      <div class="detail-field"><label>Loop back to</label>
        <select id="sd-loop-back">${backOpts}</select>
      </div>
      <div class="detail-field"><label>Max iterations</label>
        <input type="number" id="sd-loop-max" value="${lcMax}" min="1" max="20" style="width:80px">
      </div>
      <div class="detail-field"><label>Done sentinel <span class="label-hint">optional — loop stops if the output contains this text, e.g. <code>LOOP_DONE</code></span></label>
        <input id="sd-loop-sentinel" value="${escHtml(lcSent)}" placeholder="LOOP_DONE">
      </div>
      <div class="detail-field"><label>Token budget <span class="label-hint">optional — approx tokens across all iterations, 0 = unlimited</span></label>
        <input type="number" id="sd-loop-budget" value="${lc.tokenBudget || 0}" min="0" style="width:100px">
      </div>
    </div>
    <div class="detail-actions">
      <button id="sd-save" class="btn-primary">Save step</button>
      <button id="sd-del" class="btn-danger">Delete</button>
    </div>
  </div>`;
}

function bindStepEdit(step) {
  const qc = [...(step.qualityCriteria || [])];
  renderTagChips('sd-qc-tags', qc);
  bindTagInput('sd-qc-input', qc, 'sd-qc-tags');

  document.getElementById('sd-loop-enabled')?.addEventListener('change', e => {
    document.getElementById('sd-loop-fields').style.display = e.target.checked ? 'block' : 'none';
  });

  document.getElementById('sd-save')?.addEventListener('click', () => {
    const agEl    = document.getElementById('sd-agent');
    const aid     = agEl.value;
    const loopOn  = document.getElementById('sd-loop-enabled')?.checked || false;
    if (loopOn) {
      const other = (activePipe?.steps || []).find(s =>
        s.id !== step.id && s.loopConfig?.enabled);
      if (other) {
        alert(`Only one loop-enabled step per pipeline — "${other.name}" already has the loop. Disable it first.`);
        return;
      }
    }
    savePipeStep({ ...step,
      name:            document.getElementById('sd-name').value.trim() || step.name,
      agentId:         aid || null,
      agentName:       aid ? (agEl.options[agEl.selectedIndex]?.text || '') : '',
      task:            document.getElementById('sd-task').value,
      agentInput:      document.getElementById('sd-input').value,
      qualityCriteria: qc,
      modelTier:       document.getElementById('sd-tier')?.value || 'local',
      loopConfig: {
        enabled:       loopOn,
        backToStep:    Number.isNaN(parseInt(document.getElementById('sd-loop-back')?.value, 10))
                         ? step.stepIndex
                         : parseInt(document.getElementById('sd-loop-back').value, 10),
        maxIterations: parseInt(document.getElementById('sd-loop-max')?.value, 10) || 5,
        sentinel:      document.getElementById('sd-loop-sentinel')?.value.trim() || '',
        tokenBudget:   parseInt(document.getElementById('sd-loop-budget')?.value, 10) || 0,
      },
    });
    openPipeDetail(step.id);
  });
  document.getElementById('sd-del')?.addEventListener('click', () => deletePipeStep(step.id));
}

function renderTagChips(containerId, items, onRemove) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = items.map((v, i) =>
    `<span class="tag-chip">${escHtml(v)}<button class="tag-del" data-i="${i}">×</button></span>`
  ).join('');
  el.querySelectorAll('.tag-del').forEach(b => b.addEventListener('click', () => {
    items.splice(+b.dataset.i, 1);
    renderTagChips(containerId, items, onRemove);
    onRemove?.();
  }));
}

function bindTagInput(inputId, arr, tagsId) {
  document.getElementById(inputId)?.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const v = e.target.value.trim();
    if (v && !arr.includes(v)) { arr.push(v); renderTagChips(tagsId, arr); }
    e.target.value = '';
    e.preventDefault();
  });
}

function buildStepRunHtml(step, sr) {
  if (!sr || sr.status === 'pending')
    return '<div class="detail-run-empty">Waiting to start…</div>';

  // Handover banner: show which agent handed to this one
  let handoverHtml = '';
  if (step.stepIndex > 0 && pipeRunData) {
    const prevSr   = pipeRunData.find(r => r.stepIndex === step.stepIndex - 1);
    const prevStep = activePipe?.steps?.find(s => s.stepIndex === step.stepIndex - 1);
    if (prevSr && prevStep) {
      handoverHtml = `<div class="run-handover-banner">
        <span class="run-handover-arrow">←</span>
        Handed over from Step ${step.stepIndex}: <span class="run-handover-agent">${escHtml(prevStep.name)}${prevStep.agentName ? ' · ' + escHtml(prevStep.agentName) : ''}</span>
      </div>`;
    }
  }

  // Collect outputs from all previous steps that have run
  const prevOutputs = step.stepIndex > 0 && pipeRunData
    ? pipeRunData
        .filter(r => r.stepIndex < step.stepIndex && r.output)
        .map(r => {
          const prevStep = activePipe?.steps?.find(s => s.stepIndex === r.stepIndex);
          return `<div class="agent-input-step">
            <div class="agent-input-step-label">Step ${r.stepIndex + 1}: ${escHtml(prevStep?.name || '')}</div>
            <div class="agent-input-step-body">${escHtml(r.output)}</div>
            ${r.pmNotes ? `<div class="agent-input-step-pm">PM: ${escHtml(r.pmNotes)}</div>` : ''}
          </div>`;
        }).join('')
    : '';

  return `<div class="detail-run-view">
    ${handoverHtml}
    <div class="run-status-row">
      <span class="status-pill status-pill-${sr.status}">${sr.status.toUpperCase()}</span>
      ${sr.retryCount > 0 ? `<span class="run-retry-badge">retry #${sr.retryCount}</span>` : ''}
    </div>
    ${prevOutputs ? `
    <div class="detail-run-section">
      <div class="detail-run-label">Input from previous steps</div>
      <div class="agent-input-wrap">${prevOutputs}</div>
    </div>` : ''}
    <div class="detail-run-section">
      <div class="detail-run-label">Agent output</div>
      <div class="detail-run-output" id="run-out-${step.stepIndex}">${sr.output ? marked.parse(sr.output) : (sr.status === 'running' || sr.status === 'reviewing' ? '…generating…' : '')}</div>
    </div>
    ${sr.pmNotes ? `
    <div class="detail-run-section">
      <div class="detail-run-label">PM notes</div>
      <div class="detail-run-notes">${escHtml(sr.pmNotes)}</div>
    </div>` : ''}
    ${sr.qaVerdict === 'fail' ? `
    <div class="detail-run-section">
      <div class="detail-run-label detail-run-fail-label">QA fail reason</div>
      <div class="detail-run-notes detail-run-fail">${escHtml(sr.qaReason || '')}</div>
    </div>` : ''}
  </div>`;
}

// ── Run execution ─────────────────────────────────────────────────────────────

function showRunBar() {
  pipeRunStartTime = Date.now();
  const bar = document.getElementById('pipe-run-bar');
  if (bar) bar.classList.remove('hidden');
  const name = document.getElementById('pipe-run-bar-name');
  if (name) name.textContent = '● Live run';
  pipeRunBarInterval = setInterval(() => {
    const s = Math.floor((Date.now() - pipeRunStartTime) / 1000);
    const el = document.getElementById('pipe-run-bar-elapsed');
    if (el) el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);
}

function updateRunBar(stepIndex, stepName, phase) {
  const total = activePipe?.steps?.length ?? '?';
  const prog = document.getElementById('pipe-run-bar-progress');
  const ph   = document.getElementById('pipe-run-bar-phase');
  const step = document.getElementById('pipe-run-bar-step');
  if (prog) prog.textContent = `Step ${stepIndex + 1} / ${total}`;
  if (ph)   ph.textContent   = phase ? `· ${phase}` : '';
  if (step) step.textContent = stepName || '';
}

function hideRunBar() {
  clearInterval(pipeRunBarInterval);
  pipeRunBarInterval = null;
  document.getElementById('pipe-run-bar')?.classList.add('hidden');
}

// ── Stick-to-bottom log scrolling ─────────────────────────────────────────────
// Auto-scrolls a log container only while the user is pinned to its bottom.
// If they scroll up, new output leaves them alone and a "↓ New output" pill
// appears; clicking it (or scrolling back down) re-pins.
const _stickyLogs = {};   // container id → { el, pinned, pill }

function _stickyState(id) {
  const el = document.getElementById(id);
  if (!el) return null;
  let s = _stickyLogs[id];
  if (!s) {
    s = _stickyLogs[id] = { el, pinned: true, pill: null };
    el.addEventListener('scroll', () => {
      s.pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      if (s.pinned && s.pill) { s.pill.remove(); s.pill = null; }
    });
  }
  return s;
}

function logAutoScroll(id) {
  const s = _stickyState(id);
  if (!s) return;
  if (s.pinned) { s.el.scrollTop = s.el.scrollHeight; return; }
  if (s.pill || !s.el.parentElement) return;
  const pill = document.createElement('button');
  pill.className = 'log-new-pill';
  pill.textContent = '↓ New output';
  pill.addEventListener('click', () => {
    s.pinned = true;
    s.el.scrollTop = s.el.scrollHeight;
    if (s.pill) { s.pill.remove(); s.pill = null; }
  });
  s.el.parentElement.appendChild(pill);
  s.pill = pill;
}

// Call when a log is cleared or a new run starts
function logScrollReset(id) {
  const s = _stickyState(id);
  if (!s) return;
  s.pinned = true;
  if (s.pill) { s.pill.remove(); s.pill = null; }
}

// ── Throttled markdown streaming ──────────────────────────────────────────────
// Streams re-parse their whole accumulated markdown on every chunk; at 100+ KB
// that floods the main thread. Batch renders on a short timer instead.
const _mdQueue = new Map();   // key → { el, text, scrollId }
let _mdTimer = null;

function scheduleMdRender(key, el, text, scrollId) {
  _mdQueue.set(key, { el, text, scrollId });
  if (!_mdTimer) _mdTimer = setTimeout(_flushMdRenders, 150);
}

function _flushMdRenders() {
  _mdTimer = null;
  const scrollIds = new Set();
  for (const { el, text, scrollId } of _mdQueue.values()) {
    if (el?.isConnected) {
      el.innerHTML = marked.parse(text);
      if (scrollId) scrollIds.add(scrollId);
    }
  }
  _mdQueue.clear();
  scrollIds.forEach(logAutoScroll);
}

// Once a live stream grows past this, freeze its head into its own element so
// content-visibility can skip it and only the tail keeps getting re-parsed.
const STREAM_SEAL_CHARS = 16384;

function sealStream(el, text) {
  if (!el || text.length < STREAM_SEAL_CHARS) return null;
  let idx = text.lastIndexOf('\n\n');
  // huge single paragraph: fall back to any newline rather than growing forever
  if (idx < STREAM_SEAL_CHARS / 2 && text.length > STREAM_SEAL_CHARS * 4)
    idx = text.lastIndexOf('\n');
  if (idx < STREAM_SEAL_CHARS / 2) return null;
  const head = text.slice(0, idx);
  if ((head.match(/```/g) || []).length % 2) return null;  // open code fence — wait
  el.innerHTML = marked.parse(head);
  const cont = document.createElement('div');
  cont.className = el.className;
  el.after(cont);
  return { el: cont, text: text.slice(idx).replace(/^\n+/, '') };
}

function showThinkPanel() {
  const panel = document.getElementById('pipe-think');
  if (!panel) return;
  panel.classList.remove('hidden');
  document.getElementById('pipe-think-split')?.classList.remove('hidden');
  const log = document.getElementById('pipe-think-log');
  if (log) log.innerHTML = '';
  logScrollReset('pipe-think-log');
  pipeThinkStreamEl = null;
  pipeThinkStreamText = '';
}

function hideThinkPanel() {
  document.getElementById('pipe-think')?.classList.add('hidden');
  document.getElementById('pipe-think-split')?.classList.add('hidden');
  pipeThinkStreamEl = null;
  pipeThinkStreamText = '';
}

function appendThinkEntry(cls, html) {
  const log = document.getElementById('pipe-think-log');
  if (!log) return null;
  const div = document.createElement('div');
  div.className = `think-entry ${cls}`;
  div.innerHTML = html;
  log.appendChild(div);
  logAutoScroll('pipe-think-log');
  return div;
}

async function runPipeline() {
  if (!activePipe || pipeRunning) return;
  pipeRunning  = true;
  pipeCurrentRunId = null; pipeAwaitingRunId = null;
  pipeRunData  = (activePipe.steps || []).map(s => ({
    stepIndex: s.stepIndex, status: 'pending', output: '', handoverData: null, pmNotes: null,
    qaVerdict: null, qaReason: null, retryCount: 0,
  }));
  pipeTurnData = [];
  const runBtn = document.getElementById('pipe-run-btn');
  runBtn.textContent = '◼ Stop'; runBtn.title = 'Stop run';
  setPipeViewMode('run');
  showRunBar();
  if (activePipe.mode !== 'dynamic') { showThinkPanel(); appendThinkEntry('think-run-start', '▶ Run started'); }
  updateRunBar(0, activePipe.steps?.[0]?.name, 'starting');

  pipeRunAbort = new AbortController();
  try {
    // Enqueue the job, get back a jobId
    const enqueue = await fetch(`/api/pipelines/${activePipe.id}/run`, {
      method: 'POST', signal: pipeRunAbort.signal,
    });
    const { jobId, error } = await enqueue.json();
    if (error) { console.error('Pipeline enqueue error:', error); stopPipeRun(); return; }
    pipeActiveJobId = jobId;

    // Stream events from the worker via the job's SSE endpoint
    await _streamJobSSE(jobId);
  } catch (e) {
    if (e.name !== 'AbortError') console.error('Pipeline run error:', e);
  } finally {
    stopPipeRun();
  }
}

async function _streamJobSSE(jobId) {
  const resp = await fetch(`/api/jobs/${jobId}/stream`, { signal: pipeRunAbort.signal });
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (line.startsWith('data: ')) {
        try { handlePipeEvent(JSON.parse(line.slice(6))); } catch (_) {}
      }
    }
  }
}

async function maybeReconnectRunningJob(active) {
  if (!activePipe || pipeRunning) return;
  if (!active) {
    const jobs = await api('GET', `/api/jobs?pipeline_id=${activePipe.id}`);
    active = jobs?.find(j => j.status === 'running' || j.status === 'queued');
  }
  if (!active) return;

  pipeRunning  = true;
  pipeCurrentRunId = null; pipeAwaitingRunId = null;
  pipeRunData  = (activePipe.steps || []).map(s => ({
    stepIndex: s.stepIndex, status: 'pending', output: '', handoverData: null,
    pmNotes: null, qaVerdict: null, qaReason: null, retryCount: 0,
  }));
  pipeTurnData = [];
  const runBtn = document.getElementById('pipe-run-btn');
  runBtn.textContent = '◼ Stop'; runBtn.title = 'Stop run';
  setPipeViewMode('run');
  showRunBar();
  if (activePipe.mode !== 'dynamic') { showThinkPanel(); appendThinkEntry('think-run-start', '▶ Reconnected to running job'); }
  updateRunBar(0, activePipe.steps?.[0]?.name, active.status === 'queued' ? 'waiting' : 'starting');

  pipeActiveJobId = active.id;
  pipeRunAbort = new AbortController();
  try {
    await _streamJobSSE(active.id);
  } catch (e) {
    if (e.name !== 'AbortError') console.error('Pipeline reconnect error:', e);
  } finally {
    stopPipeRun();
  }
}

function cancelPipeRun() {
  // Cancel the job server-side (worker checks between steps), then detach the stream
  if (pipeActiveJobId) {
    fetch(`/api/jobs/${pipeActiveJobId}/cancel`, { method: 'POST' }).catch(() => {});
  }
  stopPipeRun();
}

function stopPipeRun() {
  pipeActiveJobId = null;
  if (pipeRunAbort) { pipeRunAbort.abort(); pipeRunAbort = null; }
  pipeRunning = false;
  hideRunBar();
  const runBtn = document.getElementById('pipe-run-btn');
  if (runBtn) { runBtn.textContent = '▶ Run'; runBtn.title = 'Run pipeline'; }
  const addBtn = document.getElementById('pipe-add-step-btn');
  if (addBtn && activePipe) addBtn.disabled = pipeViewMode === 'run';
  // Refresh the sidebar run list; in run mode fall through to viewing the finished run
  if (activePipe && pipeViewMode === 'run') enterRunView();
  else refreshPipeRuns();
}

function appendFeedbackForm(runId) {
  if (activePipe?.mode === 'dynamic') {
    const feed = document.getElementById('pipe-turn-feed');
    if (!feed) return;
    feed.querySelector('.pipe-empty-hint')?.remove();
    const div = document.createElement('div');
    div.className = 'turn-card turn-feedback';
    div.innerHTML = `
      <div class="turn-feedback-title">⟲ Run complete — review it. Feedback loops the whole run back to the start.</div>
      <div class="turn-feedback-row">
        <div class="spin-wrap"><textarea class="turn-feedback-input" rows="1" placeholder="What should change? e.g. the export link is broken — fix it"></textarea></div>
        <button class="turn-feedback-send send-btn" title="Send &amp; re-run">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h17M13 5l7 7-7 7"/></svg>
        </button>
      </div>
      <div class="turn-feedback-actions">
        <button class="btn-sm turn-feedback-approve">✓ Approve</button>
      </div>`;
    div.querySelector('.turn-feedback-send').addEventListener('click', () =>
      submitRunFeedback(runId, div.querySelector('.turn-feedback-input').value, div));
    div.querySelector('.turn-feedback-approve').addEventListener('click', () => approveRun(runId, div));
    feed.appendChild(div);
    logAutoScroll('pipe-turn-feed');
    return;
  }
  const log = document.getElementById('pipe-think-log');
  if (!log) return;
  const div = document.createElement('div');
  div.className = 'think-entry think-feedback';
  div.innerHTML = `
    <div class="think-feedback-title">⟲ Run complete — review it. Feedback loops the whole pipe back to the start.</div>
    <textarea class="think-feedback-input" rows="3" placeholder="What should change? e.g. the export link is broken — fix it"></textarea>
    <div class="think-feedback-actions">
      <button class="btn-sm think-feedback-send">⟲ Send &amp; re-run</button>
      <button class="btn-sm think-feedback-approve">✓ Approve</button>
    </div>`;
  div.querySelector('.think-feedback-send').addEventListener('click', () =>
    submitRunFeedback(runId, div.querySelector('.think-feedback-input').value, div));
  div.querySelector('.think-feedback-approve').addEventListener('click', () => approveRun(runId, div));
  log.appendChild(div);
  logAutoScroll('pipe-think-log');
}

function handlePipeEvent(evt) {
  switch (evt.type) {
    case 'run_start':
      pipeCurrentRunId = evt.runId;
      pipeViewedRunId  = evt.runId;
      if (evt.mode === 'dynamic') { pipeTurnData = []; renderTurnFeed(); }
      refreshPipeRuns();
      break;
    case 'turn_start': {
      const turn = {
        turnIndex: evt.turnIndex, action: evt.action, agentName: evt.agentName || '',
        reasoning: evt.reasoning || '', instructions: evt.instructions || '',
        output: '', workspaceDiff: '', verifyStatus: null, tier: null,
        status: 'running', superseded: false,
      };
      pipeTurnData = pipeTurnData || [];
      pipeTurnData[evt.turnIndex] = turn;
      appendTurnCard(turn);
      break;
    }
    case 'turn_done': {
      const t = pipeTurnData?.[evt.turnIndex];
      if (t) { t.status = evt.status; if (evt.error) t.output = (t.output || '') + `\n[error: ${evt.error}]`; }
      updateTurnCard(evt.turnIndex);
      break;
    }
    case 'verification_result': {
      const t = pipeTurnData?.[evt.turnIndex];
      if (t) { t.verifyStatus = evt.status; t.tier = evt.tier; t.status = 'done'; }
      updateTurnCard(evt.turnIndex);
      break;
    }
    case 'verification_override':
      appendTurnFeedNote('⚠ Orchestrator said done, but verification was not satisfied — forcing a verify turn');
      break;
    case 'turn_superseded': {
      (pipeTurnData || []).forEach(t => {
        if (t && t.turnIndex > evt.rootCauseTurn) { t.superseded = true; updateTurnCard(t.turnIndex); }
      });
      appendTurnFeedNote(`↺ Turn ${evt.rootCauseTurn + 1} identified as root cause — turns after it are superseded, correcting now`);
      break;
    }
    case 'feedback_run_start':
      appendThinkEntry('think-entry think-loop',
        `⟲ Revision ${evt.revision || ''} — user feedback: ${escHtml(evt.feedback || '')}`);
      break;
    case 'run_awaiting_feedback':
      pipeAwaitingRunId = evt.runId;
      setFeedbackNodeStatus('awaiting');
      appendFeedbackForm(evt.runId);
      refreshPipeRuns();
      if (pipeDetailId === '__feedback__') openPipeDetail('__feedback__');
      break;
    case 'step_start': {
      const sr = pipeRunData?.find(r => r.stepIndex === evt.stepIndex);
      if (sr) { sr.status = 'running'; sr.retryCount = evt.retryCount || 0; }
      setNodeStatus(evt.stepIndex, 'running');
      const stepName = activePipe?.steps?.find(s => s.stepIndex === evt.stepIndex)?.name;
      updateRunBar(evt.stepIndex, stepName, 'running');

      // Think panel: handover entry + fresh stream area
      const prevSr   = evt.stepIndex > 0 ? pipeRunData?.find(r => r.stepIndex === evt.stepIndex - 1) : null;
      const prevStep = evt.stepIndex > 0 ? activePipe?.steps?.find(s => s.stepIndex === evt.stepIndex - 1) : null;
      const retryLabel = evt.retryCount > 0 ? ` <span style="color:#e8b84b">(retry #${evt.retryCount})</span>` : '';
      if (prevStep) {
        appendThinkEntry('think-handover', `
          <div class="think-handover-from">← ${escHtml(prevStep.name)}${prevStep.agentName ? ' · ' + escHtml(prevStep.agentName) : ''} handed over</div>
          <div class="think-handover-to">▶ Step ${evt.stepIndex + 1}: ${escHtml(evt.stepName || stepName || '')}${evt.agentName ? ' · ' + escHtml(evt.agentName) : ''}${retryLabel}</div>
        `);
      } else {
        appendThinkEntry('think-handover', `
          <div class="think-handover-to">▶ Step ${evt.stepIndex + 1}: ${escHtml(evt.stepName || stepName || '')}${evt.agentName ? ' · ' + escHtml(evt.agentName) : ''}${retryLabel}</div>
        `);
      }
      // Add live stream element
      const log = document.getElementById('pipe-think-log');
      if (log) {
        const streamDiv = document.createElement('div');
        streamDiv.className = 'think-stream';
        log.appendChild(streamDiv);
        pipeThinkStreamEl = streamDiv;
        pipeThinkStreamText = '';
        pipeThinkReasonEl = null;
        pipeThinkReasonText = '';
        logAutoScroll('pipe-think-log');
      }

      if (pipeDetailId) {
        const step = activePipe?.steps?.find(s => s.id === pipeDetailId);
        if (step?.stepIndex === evt.stepIndex) openPipeDetail(pipeDetailId);
      }
      break;
    }
    case 'step_done': {
      if (evt.diffRatio != null)
        appendThinkEntry('think-entry think-loop',
          `Δ Step ${evt.stepIndex + 1}: ~${Math.round(evt.diffRatio * 100)}% changed vs previous run`);
      setNodeStatus(evt.stepIndex, 'reviewing');
      const stepNameDone = activePipe?.steps?.find(s => s.stepIndex === evt.stepIndex)?.name;
      updateRunBar(evt.stepIndex, stepNameDone, 'reviewing');
      pipeThinkStreamEl = null;
      pipeThinkStreamText = '';
      pipeThinkReasonEl = null;
      pipeThinkReasonText = '';
      break;
    }
    case 'step_thinking': {
      // Model reasoning stream — shown dimmed in the think panel, never part of step output
      const log = document.getElementById('pipe-think-log');
      if (log && !pipeThinkReasonEl) {
        pipeThinkReasonEl = document.createElement('div');
        pipeThinkReasonEl.className = 'think-stream think-reasoning';
        pipeThinkReasonText = '';
        // Keep reasoning above the answer stream created at step_start
        if (pipeThinkStreamEl) log.insertBefore(pipeThinkReasonEl, pipeThinkStreamEl);
        else log.appendChild(pipeThinkReasonEl);
      }
      if (pipeThinkReasonEl) {
        pipeThinkReasonText += evt.chunk;
        const sealed = sealStream(pipeThinkReasonEl, pipeThinkReasonText);
        if (sealed) { pipeThinkReasonEl = sealed.el; pipeThinkReasonText = sealed.text; }
        scheduleMdRender('pipeReason', pipeThinkReasonEl, pipeThinkReasonText, 'pipe-think-log');
      }
      break;
    }
    case 'step_chunk': {
      if (activePipe?.mode === 'dynamic') {
        const t = pipeTurnData?.[evt.stepIndex];
        if (t) {
          t.output = (t.output || '') + evt.chunk;
          const el = document.getElementById(`turn-out-${evt.stepIndex}`);
          if (el) scheduleMdRender(`turnOut${evt.stepIndex}`, el, t.output, 'pipe-turn-feed');
        }
        break;
      }
      const sr = pipeRunData?.find(r => r.stepIndex === evt.stepIndex);
      if (sr) sr.output = (sr.output || '') + evt.chunk;
      const el = document.getElementById(`run-out-${evt.stepIndex}`);
      if (el) scheduleMdRender(`runOut${evt.stepIndex}`, el, sr?.output || '');
      // Stream into think panel
      if (pipeThinkStreamEl) {
        pipeThinkStreamText += evt.chunk;
        const sealed = sealStream(pipeThinkStreamEl, pipeThinkStreamText);
        if (sealed) { pipeThinkStreamEl = sealed.el; pipeThinkStreamText = sealed.text; }
        scheduleMdRender('pipeStream', pipeThinkStreamEl, pipeThinkStreamText, 'pipe-think-log');
      }
      break;
    }
    case 'tool_call': {
      if (activePipe?.mode === 'dynamic') {
        const t = pipeTurnData?.[evt.stepIndex];
        if (t) {
          t.output = (t.output || '') + `\n[tool: ${evt.tool} → ${JSON.stringify(evt.result).slice(0, 120)}]\n`;
          const el = document.getElementById(`turn-out-${evt.stepIndex}`);
          if (el) el.innerHTML = marked.parse(t.output);
        }
        break;
      }
      const sr = pipeRunData?.find(r => r.stepIndex === evt.stepIndex);
      if (sr) sr.output = (sr.output || '') + `\n[tool: ${evt.tool} → ${JSON.stringify(evt.result).slice(0, 120)}]\n`;
      const el = document.getElementById(`run-out-${evt.stepIndex}`);
      if (el) el.innerHTML = marked.parse(sr?.output || '');
      appendThinkEntry('think-entry think-tool', `🔧 ${escHtml(evt.tool)} → ${escHtml(JSON.stringify(evt.result).slice(0, 80))}`);
      break;
    }
    case 'context_trimmed': {
      const parts = [];
      if (evt.results) parts.push(`${evt.results} old tool result${evt.results === 1 ? '' : 's'} shortened`);
      if (evt.turns) parts.push(`${evt.turns} old call${evt.turns === 1 ? '' : 's'} shortened`);
      if (evt.dropped) parts.push(`${evt.dropped} oldest messages replaced by a summary`);
      if (evt.overflow) parts.push('the engine said it was too big, compacting harder');
      appendThinkEntry('think-entry think-loop', `⊘ Context compacted (step ${(evt.stepIndex ?? 0) + 1}): ${escHtml(parts.join(', ') || 'trimmed')}`);
      break;
    }
    case 'step_files': {
      const files = evt.files || [];
      appendThinkEntry('think-entry think-pm', `◈ PM reads ${files.length} file${files.length === 1 ? '' : 's'} the step wrote: ${escHtml(files.slice(0, 6).join(', '))}${files.length > 6 ? '…' : ''}`);
      break;
    }
    case 'pm_start': {
      setNodeStatus(evt.stepIndex, 'reviewing');
      appendThinkEntry('think-entry think-pm', '◈ PM reviewing…');
      break;
    }
    case 'pm_verdict': {
      const sr = pipeRunData?.find(r => r.stepIndex === evt.stepIndex);
      const ok = ['pass', 'done', 'iterate'].includes(evt.verdict);
      const status = ok ? 'done' : 'retry';
      if (sr) { sr.qaVerdict = evt.verdict; sr.qaReason = evt.reason; sr.pmNotes = evt.pmNotes; sr.status = status; }
      setNodeStatus(evt.stepIndex, status);
      const stepNameV = activePipe?.steps?.find(s => s.stepIndex === evt.stepIndex)?.name;
      updateRunBar(evt.stepIndex, stepNameV, ok ? 'done' : 'retrying');
      updatePmNodeReview(evt.verdict, ok ? (evt.pmNotes || evt.feedback || 'Passed') : (evt.reason || 'Failed'));
      const verdictCls = ok ? 'think-pm-pass' : 'think-pm-fail';
      const verdictIcon = evt.verdict === 'iterate' ? '↻' : ok ? '✓' : '✗';
      appendThinkEntry(`think-entry think-pm ${verdictCls}`, `◈ PM: ${verdictIcon} ${escHtml(evt.pmNotes || evt.feedback || evt.reason || evt.verdict)}`);
      if (pipeDetailId) {
        const step = activePipe?.steps?.find(s => s.id === pipeDetailId);
        if (step?.stepIndex === evt.stepIndex) openPipeDetail(pipeDetailId);
      }
      break;
    }
    case 'step_retry': {
      const sr = pipeRunData?.find(r => r.stepIndex === evt.stepIndex);
      if (sr) { sr.status = 'retry'; sr.retryCount = evt.retryCount; }
      setNodeStatus(evt.stepIndex, 'retry');
      appendThinkEntry('think-entry think-pm think-pm-fail', `↺ Retrying step ${evt.stepIndex + 1} (#${evt.retryCount})${evt.reason ? ': ' + escHtml(evt.reason) : ''}`);
      break;
    }
    case 'feedback_triage': {
      const t = (evt.targets || []).map(n => n + 1).join(', ');
      const r = (evt.reused || []).map(n => n + 1).join(', ');
      appendThinkEntry('think-entry think-loop',
        `⊜ Feedback targets step(s) ${t || '?'}${r ? ` — reusing step(s) ${r} from previous run` : ''}`);
      break;
    }
    case 'step_reused': {
      const sr = pipeRunData?.find(r => r.stepIndex === evt.stepIndex);
      if (sr) sr.status = 'reused';
      setNodeStatus(evt.stepIndex, 'done');
      appendThinkEntry('think-entry think-loop',
        `↩ Step ${evt.stepIndex + 1}${evt.stepName ? ' "' + escHtml(evt.stepName) + '"' : ''} reused from previous run`);
      break;
    }
    case 'step_skipped': {
      const sr = pipeRunData?.find(r => r.stepIndex === evt.stepIndex);
      if (sr) sr.status = 'failed';
      setNodeStatus(evt.stepIndex, 'failed');
      appendThinkEntry('think-entry think-run-fail', `⊘ Step ${evt.stepIndex + 1} skipped${evt.reason ? ': ' + escHtml(evt.reason) : ''}`);
      break;
    }
    case 'loop_iteration': {
      const score = evt.score != null ? ` — score ${evt.score}` : '';
      const fb    = evt.feedback ? ` — ${escHtml(evt.feedback)}` : '';
      appendThinkEntry('think-entry think-loop',
        `↻ Iteration ${evt.iteration + 1}/${evt.maxIterations}${score}${fb}`);
      const info = document.getElementById('pipe-loop-info');
      if (info) info.textContent = `Iteration ${evt.iteration + 1}/${evt.maxIterations}`;
      break;
    }
    case 'loop_done': {
      const why = { evaluator_done: 'evaluator satisfied', sentinel: 'sentinel found',
                    max_iterations: 'max iterations', stalled: 'no progress',
                    budget: 'budget spent' }[evt.reason] || evt.reason;
      appendThinkEntry('think-entry think-loop',
        `⊙ Loop finished after ${evt.iteration + 1} pass(es) — ${why}` +
        (evt.score != null ? ` (score ${evt.score})` : ''));
      break;
    }
    case 'run_cancelled':
      appendThinkEntry('think-entry think-run-fail', '✕ Run cancelled');
      if (activePipe?.mode === 'dynamic') appendTurnFeedNote('✕ Run cancelled');
      break;
    // Legacy events — kept so old job logs still replay
    case 'loop_spawned': {
      appendThinkEntry('think-entry think-loop', `↻ Loop spawned (depth ${evt.depth})`);
      const info = document.getElementById('pipe-loop-info');
      if (info) info.textContent = `Loop #${evt.depth} queued`;
      break;
    }
    case 'loop_stopped':
    case 'loop_max_depth':
      appendThinkEntry('think-entry think-loop', `⊙ Loop stopped at depth ${evt.depth}`);
      break;
    case 'run_paused':
      setNodeStatus(evt.stepIndex, 'paused');
      appendThinkEntry('think-entry think-run-fail', `⏸ Paused: ${escHtml(evt.reason || '')}`);
      alert(`Pipeline paused at step ${evt.stepIndex + 1}:\n${evt.reason}`);
      break;
    case 'run_failed':
    case 'error':
      if (evt.reason || evt.message) console.warn('Pipeline:', evt.reason || evt.message);
      appendThinkEntry('think-run-fail', `✗ ${escHtml(evt.reason || evt.message || 'Failed')}`);
      if (activePipe?.mode === 'dynamic') appendTurnFeedNote(`✗ ${evt.reason || evt.message || 'Failed'}`);
      break;
    case 'run_done':
      appendThinkEntry('think-run-done', '✓ Run complete');
      if (activePipe?.mode === 'dynamic') appendTurnFeedNote('✓ Run complete');
      break;
  }
}

// ── Run replay ────────────────────────────────────────────────────────────────

async function loadRunReplay(runId) {
  const run = await api('GET', `/api/pipeline-runs/${runId}`);
  pipeViewedRunId = runId;
  if (activePipe?.mode === 'dynamic') {
    applyRunTurnData(run);
    pipeDetailId = null;
    closePipeDetail();
    setPipeViewMode('run');
    renderPipeRunList();
    return;
  }
  const stepRuns = run.stepRuns || [];
  applyRunStepData(run);
  pipeDetailId = 'replay';
  setPipeViewMode('run');
  renderPipeRunList();
  const panel = document.getElementById('pipe-detail');
  const title = document.getElementById('pipe-detail-title');
  const body  = document.getElementById('pipe-detail-body');
  panel?.classList.remove('hidden');
  title.textContent = runLabel(run) || `Run · ${(run.startedAt||'').slice(0,16).replace('T',' ')}`;
  // Group by iteration; scores from the anchor's qa data make convergence visible
  const iters = [...new Set(stepRuns.map(sr => sr.iteration || 0))].sort((a, b) => a - b);
  const rows = iters.map(it => {
    const group  = stepRuns.filter(sr => (sr.iteration || 0) === it);
    const header = iters.length > 1 ? `<div class="run-iter-header">Iteration ${it + 1}</div>` : '';
    return header + group.map(sr => `
      <div class="run-step-row"${iters.length > 1 ? ' style="padding-left:12px"' : ''}>
        <span class="status-pill status-pill-${sr.status}">${sr.status}</span>
        <span>Step ${sr.stepIndex + 1}: ${escHtml(sr.stepName)}</span>
        <button class="btn-sm run-step-btn" data-idx="${sr.stepIndex}">View</button>
      </div>`).join('');
  }).join('');
  // Feedback stays available on any finished run — it loops the whole pipe back to the start
  const finished = !['running', 'pending'].includes(run.status);
  const feedbackHtml = finished ? `
    <div class="detail-field">
      <label>Feedback on this run <span class="label-hint">all agents + the PM re-run from the start block with it</span></label>
      <textarea id="rr-fb-text" rows="3" placeholder="What should change? e.g. the export link is broken — fix it"></textarea>
    </div>
    <div class="detail-actions">
      <button id="rr-fb-send" class="btn-primary">⟲ Send &amp; re-run</button>
      ${run.status === 'awaiting_feedback' ? '<button id="rr-fb-approve">✓ Approve run</button>' : ''}
    </div>` : '';
  body.innerHTML = `<div class="detail-form">
    ${rows}
    ${feedbackHtml}
  </div>`;
  body.querySelectorAll('.run-step-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      const step = activePipe?.steps?.find(s => s.stepIndex === +btn.dataset.idx);
      if (step) openPipeDetail(step.id);
    })
  );
  document.getElementById('rr-fb-send')?.addEventListener('click', () =>
    submitRunFeedback(runId, document.getElementById('rr-fb-text')?.value));
  document.getElementById('rr-fb-approve')?.addEventListener('click', async () => {
    await approveRun(runId);
    loadRunReplay(runId);
  });
}

// ── Job tree (loop run history) ───────────────────────────────────────────────

async function showJobTree() {
  if (!activePipe) return;
  pipeDetailId = 'jobs';
  const panel = document.getElementById('pipe-detail');
  const title = document.getElementById('pipe-detail-title');
  const body  = document.getElementById('pipe-detail-body');
  panel.classList.remove('hidden');
  title.textContent = 'Job history';
  body.innerHTML = '<div class="detail-loading">Loading…</div>';
  try {
    const jobs = await api('GET', `/api/jobs?pipeline_id=${activePipe.id}`);
    if (!jobs.length) { body.innerHTML = '<div class="detail-run-empty">No jobs yet.</div>'; return; }

    // Build tree: root jobs (no parent) and their children
    const roots = jobs.filter(j => !j.parent_job_id);
    const active = new Set(['queued', 'running', 'cancelling']);

    function jobRow(j, indent) {
      const pad    = '&nbsp;'.repeat(indent * 4);
      const dur    = j.finished_at && j.started_at
        ? Math.round((new Date(j.finished_at) - new Date(j.started_at)) / 1000) + 's'
        : j.status === 'running' ? 'running…' : '–';
      const label  = j.loop_depth > 0 ? `Loop #${j.loop_depth}` : 'Run';
      const ts     = (j.created_at || '').slice(0, 16).replace('T', ' ');
      const delBtn = active.has(j.status) ? '' :
        `<button class="btn-sm job-del-btn" data-job-id="${j.id}" title="Delete this run">🗑</button>`;
      return `<div class="job-tree-row" data-depth="${j.loop_depth}">
        <span class="status-pill status-pill-${j.status}">${j.status}</span>
        ${pad}<span class="job-tree-label">${label}</span>
        <span class="job-tree-ts">${ts}</span>
        <span class="job-tree-dur">${dur}</span>
        ${j.error ? `<span class="job-tree-err" title="${escHtml(j.error)}">⚠</span>` : ''}
        ${delBtn}
      </div>`;
    }

    function buildTree(parent, indent) {
      let html = jobRow(parent, indent);
      jobs.filter(j => j.parent_job_id === parent.id)
          .forEach(child => { html += buildTree(child, indent + 1); });
      return html;
    }

    body.innerHTML = `
      <div class="detail-actions"><button id="jobs-del-all-btn" class="btn-danger">Delete all runs</button></div>
      <div class="job-tree">${roots.map(r => buildTree(r, 0)).join('')}</div>`;
    body.querySelectorAll('.job-del-btn').forEach(btn =>
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        if (!confirm('Delete this run?')) return;
        await api('DELETE', `/api/jobs/${btn.dataset.jobId}`);
        showJobTree();
      })
    );
    document.getElementById('jobs-del-all-btn')?.addEventListener('click', async () => {
      if (!confirm('Delete all run history for this pipeline?')) return;
      await api('DELETE', `/api/jobs?pipeline_id=${activePipe.id}`);
      showJobTree();
    });
  } catch (e) {
    body.innerHTML = `<div class="detail-run-empty">Error: ${escHtml(e.message)}</div>`;
  }
}

// ── Pipeline event listeners ──────────────────────────────────────────────────

document.getElementById('pipe-new-btn').addEventListener('click', createPipeline);
document.getElementById('pipe-run-btn').addEventListener('click', () => pipeRunning ? cancelPipeRun() : runPipeline());
document.getElementById('pipe-add-step-btn').addEventListener('click', addPipeStep);
document.getElementById('pipe-fit-btn').addEventListener('click', fitPipeCanvas);
document.getElementById('pipe-runs-btn').addEventListener('click', showJobTree);
document.getElementById('pipe-back-btn').addEventListener('click', () => setPipeSidebarView('list'));
document.getElementById('pipe-runs-del-btn').addEventListener('click', async () => {
  if (!activePipe || !confirm('Delete all run history for this pipeline?')) return;
  await api('DELETE', `/api/pipelines/${activePipe.id}/runs`);
  pipeViewedRunId = null;
  if (pipeDetailId === 'replay') closePipeDetail();
  refreshPipeRuns();
});
document.getElementById('pipe-settings-btn').addEventListener('click', () => openPipeDetail('settings'));
document.getElementById('pipe-detail-close').addEventListener('click', closePipeDetail);
document.getElementById('pipe-mode-edit').addEventListener('click', () => {
  if (activePipe && pipeViewMode !== 'edit') setPipeViewMode('edit');
});
document.getElementById('pipe-mode-run').addEventListener('click', () => {
  if (activePipe && pipeViewMode !== 'run') enterRunView();
});

const THINK_SPLIT_KEY = 'pipeThinkWidth';

// Vertical splitter between the canvas area and the Live output panel
(function initThinkSplit() {
  const handle = document.getElementById('pipe-think-split');
  const panel  = document.getElementById('pipe-think');
  if (!handle || !panel) return;

  const saved = parseFloat(localStorage.getItem(THINK_SPLIT_KEY));
  if (!isNaN(saved) && saved >= 240) panel.style.width = `${saved}px`;

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    function onMove(ev) {
      const host = panel.parentElement.getBoundingClientRect();
      let w = host.right - ev.clientX;
      w = Math.min(host.width * 0.7, Math.max(240, w));
      panel.style.width = `${w}px`;
    }
    function onUp() {
      handle.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      const w = parseFloat(panel.style.width);
      if (!isNaN(w)) localStorage.setItem(THINK_SPLIT_KEY, w);
    }
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
  });
})();

// ── Brain ─────────────────────────────────────────────────────────────────────

let brainThread      = null;
let brainAbort       = null;
let brainBusy        = false;
let brainAutoAccept  = false;

const API_REFERENCE = [
  { method: 'GET',    path: '/api/settings',             group: 'settings' },
  { method: 'POST',   path: '/api/settings',             group: 'settings' },
  { method: 'GET',    path: '/api/agents',               group: 'agents' },
  { method: 'POST',   path: '/api/agents',               group: 'agents' },
  { method: 'PUT',    path: '/api/agents/:id',           group: 'agents' },
  { method: 'DELETE', path: '/api/agents/:id',           group: 'agents' },
  { method: 'GET',    path: '/api/threads',              group: 'threads' },
  { method: 'POST',   path: '/api/threads',              group: 'threads' },
  { method: 'PUT',    path: '/api/threads/:id',          group: 'threads' },
  { method: 'DELETE', path: '/api/threads/:id',          group: 'threads' },
  { method: 'GET',    path: '/api/threads/:id/messages', group: 'threads' },
  { method: 'POST',   path: '/api/threads/:id/messages', group: 'threads' },
  { method: 'DELETE', path: '/api/threads/:id/messages', group: 'threads' },
  { method: 'GET',    path: '/api/tasks',                group: 'tasks' },
  { method: 'POST',   path: '/api/tasks',                group: 'tasks' },
  { method: 'PUT',    path: '/api/tasks/:id',            group: 'tasks' },
  { method: 'DELETE', path: '/api/tasks/:id',            group: 'tasks' },
  { method: 'GET',    path: '/api/tasks/:id/runs',       group: 'tasks' },
  { method: 'POST',   path: '/api/tasks/:id/runs',       group: 'tasks' },
  { method: 'GET',    path: '/api/activity?days=N',      group: 'activity' },
  { method: 'GET',    path: '/api/plans',                group: 'plans' },
  { method: 'GET',    path: '/api/plans/:name',          group: 'plans' },
  { method: 'POST',   path: '/api/plans/:name',          group: 'plans' },
  { method: 'DELETE', path: '/api/plans/:name',          group: 'plans' },
  { method: 'GET',    path: '/api/brain/status',         group: 'brain' },
  { method: 'GET',    path: '/api/export',               group: 'data' },
  { method: 'POST',   path: '/api/import',               group: 'data' },
  { method: 'DELETE', path: '/api/data',                 group: 'data' },
];

const DEFAULT_BRAIN_PRE_PROMPT =
`You are the Brain — the central AI assistant for a local Ollama automation platform. You help the user manage and operate the system: creating agents, scheduling tasks, writing plans, and working with files.

## What this system can do
- **Agents** — AI personas with a custom model, system prompt, and native tools (file system, web search/fetch, shell, browser) via Ollama function calling
- **Tasks** — automated prompts that run on a schedule (daily, weekly, monthly, or cron) using any agent
- **Plans** — markdown strategy documents that can be broken into tasks
- **Chat** — multi-thread conversations with any model or agent
- **Files** — the shared projects/ workspace; agents with the "File system" native tool enabled can read/write there directly during chat
- **Web** — agents with the "Web search & fetch" native tool enabled can search and fetch URLs (DuckDuckGo search, HTTP fetch with HTML stripping) during chat
- **You (Brain)** — have full file access (projects/) and full web access`;

function buildBrainSystemPrompt(status) {
  const agentLines = status.agents?.length
    ? status.agents.map(a => {
        const caps = a.tools ? Object.keys(a.tools).filter(k => a.tools[k]).join(', ') : '';
        return `  - "${a.name}"  id: ${a.id}  model: ${a.model || '—'}${caps ? `  [tools: ${caps}]` : ''}` +
               (a.systemPrompt ? `\n    purpose: ${a.systemPrompt.slice(0, 120)}` : '');
      }).join('\n')
    : '  (none)';

  const taskLines = status.tasks?.length
    ? status.tasks.map(t => {
        const s = t.schedule || {};
        const sched = s.type && s.type !== 'manual'
          ? `${s.type}${s.time ? ' @ ' + s.time : ''}`
          : 'manual';
        const agent = status.agents?.find(a => a.id === t.agentId);
        return `  - "${t.name}"  [${sched}]${agent ? '  agent: ' + agent.name : ''}`;
      }).join('\n')
    : '  (none)';

  const planLines = status.plans?.length
    ? status.plans.map(p => `  - ${p.replace(/\.md$/, '')}`).join('\n')
    : '  (none)';

  // File workspace listing
  const projectFiles = status.projectFiles?.length
    ? status.projectFiles.map(f => `  - ${f}`).join('\n')
    : '  (empty)';

  const intro = settings.brainPrePrompt?.trim() || DEFAULT_BRAIN_PRE_PROMPT;

  return `${intro}

## Agents (${status.agents?.length ?? 0})
${agentLines}

## Tasks (${status.tasks?.length ?? 0})
${taskLines}

## Plans
${planLines}

## Stats
Threads: ${status.threadCount ?? 0} · Messages: ${status.messageCount ?? 0} · Task runs: ${status.runCount ?? 0}

## File workspaces
projects/
${projectFiles}

## Actions
Emit a fenced \`\`\`action block with a JSON object to propose a change. The user sees a confirmation card and must click Confirm before anything executes.

Create agent:
\`\`\`action
{"type":"create_agent","name":"Name","model":"llama3.1:8b","systemPrompt":"You are...","temperature":0.7}
\`\`\`

Create task:
\`\`\`action
{"type":"create_task","name":"Name","model":"llama3.1:8b","agentId":"<id-or-null>","promptTemplate":"Do X on {{date}}.","schedule":{"type":"daily","time":"08:00"}}
\`\`\`
Schedule options: {"type":"manual"} | {"type":"daily","time":"HH:MM"} | {"type":"weekly","day":0-6,"time":"HH:MM"} | {"type":"monthly","monthDay":1-31,"time":"HH:MM"}

Create plan:
\`\`\`action
{"type":"create_plan","name":"Name","content":"# Plan\\n\\n..."}
\`\`\`

Write file (projects/):
\`\`\`action
{"type":"write_file","scope":"project","path":"subfolder/file.md","content":"..."}
\`\`\`

List files:
\`\`\`action
{"type":"list_files","scope":"project"}
\`\`\`

Web search (DuckDuckGo):
\`\`\`action
{"type":"web_search","query":"your search terms"}
\`\`\`

Fetch a URL (returns cleaned text, private IPs blocked):
\`\`\`action
{"type":"web_fetch","url":"https://example.com/page"}
\`\`\`

Rules:
- Always briefly explain what you're about to do before each block.
- Use exact agent ids from the list above.
- After web results are fetched the user clicks "Send to chat" before you see the content — wait for that.
- Keep responses concise and practical.`
  + (brainAutoAccept
    ? '\n\n## Auto-accept mode is ON\nEvery action block you emit will execute immediately without manual confirmation. Act directly — write files, create agents, create tasks — without hedging or asking permission. Emit the action block and it will run.'
    : '');
}

function renderHomeChat() {
  const win = document.getElementById('home-chat-window');
  if (!win || !brainThread) return;
  win.innerHTML = '';
  const msgs = brainThread.messages.filter(m => m.role !== 'system');
  if (!msgs.length) {
    win.innerHTML = '<p class="brain-empty">Ask anything about this system — its APIs, data, architecture, or current state.</p>';
    return;
  }
  msgs.forEach(m => appendHomeChatMsgEl(win, m.role, m.content, m.meta));
  // Coming back to Home mid-reply: re-attach the live turn instead of losing it.
  if (brainLiveTurn) win.appendChild(brainLiveTurn);
  win.scrollTop = win.scrollHeight;
}

let brainLiveTurn = null;   // the Brain reply streaming right now (a .chat-turn wrapper), if any

function appendHomeChatMsgEl(win, role, content, meta = null) {
  const div = document.createElement('div');
  div.className = `brain-msg brain-msg-${role}`;
  if (role === 'assistant') {
    div.innerHTML = marked.parse((content || '') + turnStatusMarkdown(content, meta));
  } else {
    div.textContent = content || '';
  }
  win.appendChild(div);
  return div;
}

async function sendHomeBrainMessage(text) {
  if (brainBusy || !brainThread || !text) return;

  const model = document.getElementById('home-model-select')?.value || models[0] || '';
  if (!model) { alert('No model selected'); return; }

  brainBusy = true;
  document.getElementById('home-send-btn').disabled  = true;
  document.getElementById('home-abandon-btn').hidden = false;

  const userMsg = { id: uid(), role: 'user', content: text };
  brainThread.messages.push(userMsg);
  api('POST', `/api/threads/${brainThread.id}/messages`, userMsg).catch(() => {});

  document.getElementById('section-home').classList.add('home-active');
  const win = document.getElementById('home-chat-window');
  win.querySelector('.brain-empty')?.remove();
  appendHomeChatMsgEl(win, 'user', text);
  win.scrollTop = win.scrollHeight;

  let status = {};
  try { status = await api('GET', '/api/brain/status'); } catch (_) {}

  const apiMessages = [
    { role: 'system', content: buildBrainSystemPrompt(status) },
    ...brainThread.messages
      .filter(m => m.role !== 'system')
      .map(m => ({ role: m.role, content: m.content })),
  ];

  const assistantDiv = document.createElement('div');
  assistantDiv.className = 'brain-msg brain-msg-assistant';
  // Reply, tool calls and ask_user cards share one layout-transparent wrapper so
  // renderHomeChat (run whenever Home is shown) can re-attach them mid-stream.
  const turnEl = document.createElement('div');
  turnEl.className = 'chat-turn';
  turnEl.appendChild(assistantDiv);
  win.appendChild(turnEl);
  brainLiveTurn = turnEl;

  brainAbort = new AbortController();
  let full = '';
  let stopped = false, failure = '';

  // Brain's tools come from the server ('brain' surface): reading and web,
  // no direct writes, since Brain changes files only through its confirm cards.

  let toolWrap = null;
  let toolIdx  = 0;
  try {
    const { content, error } = await runAgentTurn({
      messages: apiMessages,
      surface: 'brain',
      model,
      numCtx: 8192,
      signal: brainAbort.signal,
      onChunk(chunk) {
        full += chunk;
        assistantDiv.innerHTML = marked.parse(full);
        win.scrollTop = win.scrollHeight;
      },
      onToolEvent(ev) {
        if (ev.phase === 'batch_started') {
          toolWrap = renderToolCallBubble(turnEl, ev.calls.map(c => ({ function: { name: c.tool, arguments: c.args } })));
          win.scrollTop = win.scrollHeight;
          toolIdx = 0;
        } else {
          renderToolResultBubble(toolWrap, toolIdx++, ev.result);
          full = '';
          assistantDiv.innerHTML = '';
        }
      },
      onClientTool: (name, params) => {
        const answer = askUserClientTool(turnEl, name, params);
        win.scrollTop = win.scrollHeight;
        return answer;
      },
    });
    if (error) throw new Error(error);
    full = content;
    renderWithActions(assistantDiv, full);
    win.scrollTop = win.scrollHeight;
  } catch (e) {
    if (e.name !== 'AbortError' && e.message !== 'cancelled') failure = e.message || String(e);
    else stopped = true;
  }
  const turnMeta = (stopped || failure) ? { ...(stopped ? { stopped: true } : {}), ...(failure ? { error: failure } : {}) } : null;
  if (turnMeta) assistantDiv.innerHTML = marked.parse((full || '') + turnStatusMarkdown(full, turnMeta));

  const assistantMsg = { id: uid(), role: 'assistant', content: full, ...(turnMeta ? { meta: turnMeta } : {}) };
  brainThread.messages.push(assistantMsg);
  if (brainLiveTurn === turnEl) brainLiveTurn = null;
  api('POST', `/api/threads/${brainThread.id}/messages`, assistantMsg).catch(() => {});

  brainAbort = null;
  brainBusy  = false;
  document.getElementById('home-send-btn').disabled  = false;
  document.getElementById('home-abandon-btn').hidden = true;
}

async function loadBrainPanel() {
  const body = document.getElementById('brain-panel-body');
  if (!body) return;
  body.innerHTML = '<p class="brain-empty" style="padding:12px 14px">Loading…</p>';

  let status = {};
  try { status = await api('GET', '/api/brain/status'); } catch (e) {
    body.innerHTML = `<p class="brain-empty" style="padding:12px 14px">Could not load: ${escHtml(e.message)}</p>`;
    return;
  }

  // Build API reference grouped by group
  const groups = {};
  API_REFERENCE.forEach(e => {
    if (!groups[e.group]) groups[e.group] = [];
    groups[e.group].push(e);
  });
  const apiHtml = Object.entries(groups).map(([grp, entries]) => `
    <div class="brain-api-group">
      <div class="brain-api-group-hdr">${escHtml(grp)}</div>
      ${entries.map(e => `
        <div class="brain-api-entry">
          <span class="brain-method brain-method-${e.method.toLowerCase()}">${escHtml(e.method)}</span>
          <span class="brain-path">${escHtml(e.path)}</span>
        </div>`).join('')}
    </div>`).join('');

  // Build DB overview
  const counts = [
    ['Agents',    status.agents?.length    ?? '—'],
    ['Tasks',     status.tasks?.length     ?? '—'],
    ['Threads',   status.threadCount       ?? '—'],
    ['Messages',  status.messageCount      ?? '—'],
    ['Task runs', status.runCount          ?? '—'],
    ['Plans',     status.plans?.length     ?? '—'],
  ];
  const countsHtml = `<div class="brain-db-counts">${
    counts.map(([l, n]) =>
      `<div class="brain-db-count"><span>${l}</span><span class="brain-db-count-n">${n}</span></div>`
    ).join('')
  }</div>`;

  const agentsHtml = status.agents?.length ? `
    <div class="brain-db-group-hdr">Agents</div>
    ${status.agents.map(a => `
      <div class="brain-db-item">
        <span class="brain-db-name">${escHtml(a.name)}</span>
        <span class="brain-db-sub">${modelBadgesHtml(a.model)}</span>
      </div>`).join('')}` : '';

  const tasksHtml = status.tasks?.length ? `
    <div class="brain-db-group-hdr">Tasks</div>
    ${status.tasks.map(t => {
      const s     = t.schedule || {};
      const sched = s.type && s.type !== 'manual' ? s.type : 'manual';
      return `<div class="brain-db-item">
        <span class="brain-db-name">${escHtml(t.name)}</span>
        <span class="brain-db-sub">${escHtml(sched)}</span>
      </div>`;
    }).join('')}` : '';

  const plansHtml = status.plans?.length ? `
    <div class="brain-db-group-hdr">Plans</div>
    ${status.plans.map(p =>
      `<div class="brain-db-item brain-db-item-plan">${escHtml(p.replace(/\.md$/, ''))}</div>`
    ).join('')}` : '';

  body.innerHTML = `
    <details class="brain-section-details" open>
      <summary class="brain-section-hdr">API Reference</summary>
      <div class="brain-api-list">${apiHtml}</div>
    </details>
    <details class="brain-section-details" open>
      <summary class="brain-section-hdr">Database</summary>
      <div class="brain-db-list">${countsHtml}${agentsHtml}${tasksHtml}${plansHtml}</div>
    </details>`;
}

// ── Code ──────────────────────────────────────────────────────────────────────

function switchCodeMode(mode) {
  const vsPanel    = document.getElementById('code-vscode-panel');
  const editorWrap = document.getElementById('code-editor-wrap');
  document.querySelectorAll('.code-mode-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  if (mode === 'vscode') {
    vsPanel.style.display    = 'flex';
    editorWrap.style.display = 'none';
    const frame = document.getElementById('code-server-frame');
    if (!frame.getAttribute('src')) frame.src = settings.codeServerUrl || CODE_SERVER_DEFAULT;
  } else {
    vsPanel.style.display    = 'none';
    editorWrap.style.display = 'flex';
  }
}

document.querySelectorAll('.code-mode-btn').forEach(btn => {
  btn.addEventListener('click', () => switchCodeMode(btn.dataset.mode));
});

let codeModuleInited = false;
function initCode() {
  switchCodeMode('editor');
  if (codeModuleInited) return;
  if (window.CodeEditorApp) {
    codeModuleInited = true;
    window.CodeEditorApp.initCode();
  }
}


// ── Init ──────────────────────────────────────────────────────────────────────
async function init() {
  await Promise.all([loadSettings(), loadAgents(), loadSkills(), loadTasks(), load(), loadHosts()]);
  applyTheme(settings.theme || DEFAULT_THEME);
  maybeShowWelcomeOverlay();
  await fetchModels();
  startModelsPolling();
  refreshAgentDropdown();
  refreshSkillDropdown();
  // Restore last active thread's model/agent
  const t = activeThread();
  if (t?.model && models.includes(t.model)) { modelSelect.value = t.model; state.model = t.model; }
  if (t?.systemPrompt) systemPrompt.value = t.systemPrompt;
  if (t?.agentId) { agentSelect.value = t.agentId; state.selectedAgentId = t.agentId; }

  if (state.threads.length === 0) createThread();
  else { renderSidebar(); renderChat(); }
  initHome();
}

function maybeShowWelcomeOverlay() {
  if (settings.welcomeDismissed) return;
  document.getElementById('welcome-overlay').hidden = false;
}

document.getElementById('welcome-dismiss-btn').addEventListener('click', async () => {
  settings.userName = document.getElementById('welcome-name-input').value.trim();
  homeGreeting.textContent = homeGreetingText();
  settings.welcomeDismissed = true;
  document.getElementById('welcome-overlay').hidden = true;
  await api('POST', '/api/settings', { welcomeDismissed: true, userName: settings.userName }).catch(() => {});
});

// ── Debug panel ───────────────────────────────────────────────────────────────

let dbgPollTimer    = null;
let dbgLogSse       = null;
let dbgSelectedJob  = null;
let dbgChunkEls     = {};
let dbgThinkStreamEl = null;  // current live-stream div in think panel
let dbgThinkStreamText = '';  // raw markdown accumulated for dbgThinkStreamEl
let dbgPrevStepEvt  = null;   // last step_start evt, for handover labels

function initDebug() {
  if (dbgPollTimer) clearInterval(dbgPollTimer);
  dbgSelectedJob = null;
  dbgChunkEls    = {};
  document.getElementById('dbg-log-body').innerHTML = '<p class="dbg-log-empty">Click a job on the left to view its output log.</p>';
  document.getElementById('dbg-log-title').textContent  = 'Select a job to view its log';
  document.getElementById('dbg-log-status').textContent = '';
  dbgLoadStatus();
  dbgPollTimer = setInterval(dbgLoadStatus, 3000);
}
document.getElementById('brain-refresh-btn').addEventListener('click', loadBrainPanel);

function stopDebug() {
  if (dbgPollTimer) { clearInterval(dbgPollTimer); dbgPollTimer = null; }
  if (dbgLogSse)    { dbgLogSse.close(); dbgLogSse = null; }
}

async function dbgLoadStatus() {
  try {
    const data = await api('GET', '/api/debug/status');
    dbgRenderWorker(data.worker, data.db);
    dbgRenderJobs(data.jobs);
    if (!dbgSelectedJob) {
      const running = data.jobs.find(j => j.status === 'running');
      if (running) dbgSelectJob(running);
    }
  } catch (e) {
    document.getElementById('dbg-worker-info').textContent = 'Error: ' + e.message;
  }
}

function dbgRenderWorker(w, db) {
  const active = (w.ActiveState || '').toLowerCase();
  const dot    = active === 'active' ? 'active' : (active ? 'inactive' : 'unknown');
  const pid    = w.MainPID && w.MainPID !== '0' ? `PID&nbsp;${w.MainPID}` : '';
  const nrest  = w.NRestarts ? `Restarts:&nbsp;${w.NRestarts}` : '';
  const sub    = w.SubState || active || '?';
  const dbMB   = db ? `DB&nbsp;${(db.size_bytes / 1048576).toFixed(1)}&nbsp;MB` : '';
  const walMB  = db?.wal_bytes > 0 ? `&nbsp;·&nbsp;WAL&nbsp;${(db.wal_bytes / 1048576).toFixed(1)}&nbsp;MB` : '';
  const parts  = [pid, nrest, dbMB + walMB].filter(Boolean).join('&nbsp;&nbsp;·&nbsp;&nbsp;');
  document.getElementById('dbg-worker-dot').className = `dbg-worker-dot ${dot}`;
  document.getElementById('dbg-worker-info').innerHTML = `<b>${sub}</b>${parts ? `&nbsp;&nbsp;·&nbsp;&nbsp;${parts}` : ''}`;
}

function dbgDuration(start, end) {
  if (!start) return '';
  const ms = Math.abs(new Date(end || Date.now()) - new Date(start));
  if (ms < 60000)   return `${Math.round(ms / 1000)}s`;
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
  return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`;
}

function dbgRenderJobs(jobs) {
  const list = document.getElementById('dbg-jobs-list');
  list.innerHTML = '';
  document.getElementById('dbg-jobs-count').textContent = jobs.length;
  jobs.forEach(job => {
    const dur  = dbgDuration(job.started_at, job.status !== 'running' ? job.finished_at : null);
    const name = job.pipeline_name || `Pipeline ${(job.pipeline_id || '').slice(-6)}`;
    const row  = document.createElement('div');
    row.className    = 'dbg-job-row' + (dbgSelectedJob?.id === job.id ? ' active' : '');
    row.dataset.jobId = job.id;
    row.innerHTML = `
      <div class="dbg-job-top">
        <span class="dbg-job-status ${job.status}">${job.status}</span>
        <span class="dbg-job-name" title="${escHtml(name)}">${escHtml(name)}</span>
        <span class="dbg-stat">${dur}</span>
      </div>
      <div class="dbg-job-meta">${(job.created_at || '').slice(0, 19).replace('T', ' ')}${job.loop_depth > 0 ? ` · loop ${job.loop_depth}` : ''}</div>
      ${job.error ? `<div class="dbg-job-error" title="${escHtml(job.error)}">${escHtml(job.error)}</div>` : ''}
    `;
    row.addEventListener('click', () => dbgSelectJob(job));
    list.appendChild(row);
  });
}

function dbgSelectJob(job) {
  dbgSelectedJob = job;
  document.querySelectorAll('.dbg-job-row').forEach(r =>
    r.classList.toggle('active', r.dataset.jobId === job.id)
  );
  const name = job.pipeline_name || `Job ${job.id.slice(-8)}`;
  document.getElementById('dbg-log-title').textContent  = name;
  document.getElementById('dbg-log-status').textContent = job.status;
  document.getElementById('dbg-log-status').className   = `dbg-job-status ${job.status}`;
  const logBody = document.getElementById('dbg-log-body');
  logBody.innerHTML = '';
  logScrollReset('dbg-log-body');
  logScrollReset('dbg-think-body');
  dbgChunkEls = {};
  dbgThinkStreamEl = null;
  dbgThinkStreamText = '';
  dbgPrevStepEvt   = null;
  const thinkBody = document.getElementById('dbg-think-body');
  if (thinkBody) thinkBody.innerHTML = '';
  if (dbgLogSse) { dbgLogSse.close(); dbgLogSse = null; }
  dbgLogSse = new EventSource(`/api/jobs/${job.id}/stream`);
  dbgLogSse.onmessage = e => { try { dbgAppendEvent(JSON.parse(e.data)); } catch (_) {} };
  dbgLogSse.onerror   = () => { dbgLogSse.close(); dbgLogSse = null; };
}

function dbgThinkAppend(cls, html) {
  const body = document.getElementById('dbg-think-body');
  if (!body) return null;
  const div = document.createElement('div');
  div.className = cls;
  div.innerHTML = html;
  body.appendChild(div);
  logAutoScroll('dbg-think-body');
  return div;
}

function dbgAppendEvent(ev) {
  const logBody = document.getElementById('dbg-log-body');

  switch (ev.type) {
    case 'step_start': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-step-start';
      el.textContent = `▸ Step ${(ev.stepIndex ?? 0) + 1}${ev.stepName ? ': ' + ev.stepName : ''}${ev.agentName ? ' (' + ev.agentName + ')' : ''}`;
      logBody.appendChild(el);
      dbgChunkEls[ev.stepIndex] = null;

      // Think panel: handover + fresh stream area
      const handover = dbgThinkAppend('dbg-think-handover', `
        ${dbgPrevStepEvt ? `<div class="dbg-think-handover-from">← Step ${(dbgPrevStepEvt.stepIndex ?? 0) + 1}${dbgPrevStepEvt.stepName ? ': ' + escHtml(dbgPrevStepEvt.stepName) : ''}${dbgPrevStepEvt.agentName ? ' · ' + escHtml(dbgPrevStepEvt.agentName) : ''} handed over</div>` : ''}
        <div class="dbg-think-handover-to">▶ Step ${(ev.stepIndex ?? 0) + 1}${ev.stepName ? ': ' + escHtml(ev.stepName) : ''}${ev.agentName ? ' · ' + escHtml(ev.agentName) : ''}${ev.retryCount > 0 ? ' <span style="color:#e8b84b">(retry #' + ev.retryCount + ')</span>' : ''}</div>
      `);
      const thinkTitle = document.getElementById('dbg-think-title');
      if (thinkTitle) thinkTitle.textContent = `Step ${(ev.stepIndex ?? 0) + 1}${ev.agentName ? ' · ' + ev.agentName : ''}`;
      const streamDiv = document.createElement('div');
      streamDiv.className = 'dbg-think-stream';
      document.getElementById('dbg-think-body')?.appendChild(streamDiv);
      dbgThinkStreamEl = streamDiv;
      dbgThinkStreamText = '';
      dbgPrevStepEvt = ev;
      break;
    }
    case 'step_chunk': {
      let pre = dbgChunkEls[ev.stepIndex];
      if (!pre) {
        pre = document.createElement('pre');
        pre.className = 'dbg-ev-chunk';
        logBody.appendChild(pre);
        dbgChunkEls[ev.stepIndex] = pre;
      }
      pre.textContent += ev.chunk;
      // Mirror into think panel
      if (dbgThinkStreamEl) {
        dbgThinkStreamText += ev.chunk;
        const sealed = sealStream(dbgThinkStreamEl, dbgThinkStreamText);
        if (sealed) { dbgThinkStreamEl = sealed.el; dbgThinkStreamText = sealed.text; }
        scheduleMdRender('dbgStream', dbgThinkStreamEl, dbgThinkStreamText, 'dbg-think-body');
      }
      break;
    }
    case 'tool_call': {
      const wrap = document.createElement('div');
      wrap.className = 'dbg-ev-tool';
      const hdr  = document.createElement('div');
      hdr.className = 'dbg-ev-tool-hdr';
      hdr.innerHTML = `<span>🔧</span><b>${escHtml(ev.tool)}</b><span class="dbg-ev-tool-hint">expand result</span>`;
      const body = document.createElement('div');
      body.className = 'dbg-ev-tool-body';
      body.textContent = JSON.stringify(ev.result, null, 2);
      hdr.addEventListener('click', () => body.classList.toggle('open'));
      wrap.appendChild(hdr);
      wrap.appendChild(body);
      logBody.appendChild(wrap);
      dbgChunkEls[ev.stepIndex] = null;
      dbgThinkStreamEl = null;
      dbgThinkAppend('dbg-think-meta dbg-think-tool', `🔧 ${escHtml(ev.tool)} → ${escHtml(JSON.stringify(ev.result).slice(0, 80))}`);
      break;
    }
    case 'step_files': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = `◈ PM reads the files step ${(ev.stepIndex ?? 0) + 1} wrote: ${(ev.files || []).join(', ')}`;
      logBody.appendChild(el);
      break;
    }
    case 'pm_start': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = `◈ PM reviewing step ${(ev.stepIndex ?? 0) + 1}…`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-pm', '◈ PM reviewing…');
      break;
    }
    case 'pm_verdict': {
      const pass = ev.verdict === 'pass';
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = `◈ PM step ${(ev.stepIndex ?? 0) + 1}: ${ev.verdict}${ev.pmNotes || ev.reason ? ' — ' + (ev.pmNotes || ev.reason) : ''}`;
      logBody.appendChild(el);
      const vcls = pass ? 'dbg-think-pass' : 'dbg-think-fail';
      dbgThinkAppend(`dbg-think-meta dbg-think-pm ${vcls}`, `◈ PM: ${pass ? '✓' : '✗'} ${escHtml(ev.pmNotes || ev.reason || ev.verdict)}`);
      break;
    }
    case 'error': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-error';
      el.textContent = '✖ ' + (ev.message || JSON.stringify(ev));
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-err', `✖ ${escHtml(ev.message || '')}`);
      break;
    }
    case 'run_done': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-done';
      el.textContent = '✓ Pipeline run complete';
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-done', '✓ Run complete');
      dbgThinkStreamEl = null;
      break;
    }
    case 'run_failed': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-error';
      el.textContent = '✖ Run failed' + (ev.reason ? ': ' + ev.reason : '');
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-err', `✖ Run failed${ev.reason ? ': ' + escHtml(ev.reason) : ''}`);
      dbgThinkStreamEl = null;
      break;
    }
    case 'step_retry': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = `↺ Step ${(ev.stepIndex ?? 0) + 1} retry #${ev.retryCount}: ${ev.reason || ''}`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-fail', `↺ Retry #${ev.retryCount}${ev.reason ? ': ' + escHtml(ev.reason) : ''}`);
      break;
    }
    case 'step_skipped': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = `⊘ Step ${(ev.stepIndex ?? 0) + 1} skipped: ${ev.reason || ''}`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-fail', `⊘ Skipped${ev.reason ? ': ' + escHtml(ev.reason) : ''}`);
      break;
    }
    case 'feedback_triage': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      const t = (ev.targets || []).map(n => n + 1).join(', ');
      const r = (ev.reused || []).map(n => n + 1).join(', ');
      el.textContent = `⊜ Feedback targets step(s) ${t || '?'}${r ? ` — reusing step(s) ${r}` : ''}`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-loop', `⊜ Triage: revise ${t || '?'}${r ? `, reuse ${r}` : ''}`);
      break;
    }
    case 'step_reused': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = `↩ Step ${(ev.stepIndex ?? 0) + 1} reused from previous run`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-loop', `↩ Step ${(ev.stepIndex ?? 0) + 1} reused`);
      break;
    }
    case 'loop_iteration': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      const score = ev.score != null ? ` score ${ev.score}` : '';
      el.textContent = `↻ Loop iteration ${ev.iteration + 1}/${ev.maxIterations}${score}${ev.feedback ? ' — ' + ev.feedback : ''}`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-loop', `↻ Iteration ${ev.iteration + 1}/${ev.maxIterations}${score}`);
      break;
    }
    case 'loop_done': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      const why = { evaluator_done: 'evaluator satisfied', sentinel: 'sentinel found',
                    max_iterations: 'max iterations', stalled: 'no progress',
                    budget: 'budget spent' }[ev.reason] || ev.reason;
      el.textContent = `⊙ Loop finished after ${ev.iteration + 1} pass(es) — ${why}`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-loop', `⊙ Loop done — ${why}`);
      break;
    }
    case 'run_cancelled': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-fail';
      el.textContent = '✕ Run cancelled';
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-fail', '✕ Run cancelled');
      break;
    }
    // Legacy events — kept so old job logs still replay
    case 'loop_spawned': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = `↻ Loop depth ${ev.depth} spawned (job …${(ev.childJobId || '').slice(-8)})`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-loop', `↻ Loop spawned (depth ${ev.depth})`);
      break;
    }
    case 'loop_stopped':
    case 'loop_max_depth': {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = ev.type === 'loop_max_depth'
        ? `⊡ Loop max depth (${ev.depth}) reached`
        : `⊠ Loop stopped at depth ${ev.depth}`;
      logBody.appendChild(el);
      dbgThinkAppend('dbg-think-meta dbg-think-loop',
        ev.type === 'loop_max_depth' ? `⊡ Max depth (${ev.depth})` : `⊠ Loop stopped at depth ${ev.depth}`);
      break;
    }
    default: {
      const el = document.createElement('div');
      el.className = 'dbg-ev-info';
      el.textContent = JSON.stringify(ev);
      logBody.appendChild(el);
    }
  }

  logAutoScroll('dbg-log-body');
}

document.getElementById('dbg-restart-btn').addEventListener('click', async () => {
  if (!confirm('Restart atlantis-worker?')) return;
  try {
    await api('POST', '/api/debug/restart', {});
    setTimeout(dbgLoadStatus, 1500);
  } catch (e) { alert('Restart failed: ' + e.message); }
});

// ── Models section ────────────────────────────────────────────────────────────
const modelsUI = { inited: false, sysinfo: null, installed: [], results: [], query: '', page: 1,
                   cap: '', sort: '', fit: '', minPulls: 0, hostId: '' };

const hostsUI = { inited: false };
let hosts = [];
let hostStatus = {};
let hostsPollTimer = null;
let hostsEditingId = null;
let sshCheckStatus = {};
const HOST_OS_LABELS  = { macos: 'macOS', linux: 'Linux', windows: 'Windows' };
const HOST_GPU_LABELS = { nvidia: 'NVIDIA', apple_silicon: 'Apple Silicon', amd: 'AMD', cpu_only: 'CPU only' };
const HOST_CAPACITY_LABELS = { full: 'Full', limited: 'Limited' };

function initModels() {
  if (!modelsUI.inited) {
    modelsUI.inited = true;
    const input = document.getElementById('models-search-input');
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        modelsUI.query = input.value.trim();
        modelsUI.page  = 1;
        searchHub();
      }
    });
    // Capability & sort are hub-side: refetch from page 1
    document.getElementById('models-filter-cap').addEventListener('change', e => {
      modelsUI.cap = e.target.value; modelsUI.page = 1; searchHub();
    });
    document.getElementById('models-filter-sort').addEventListener('change', e => {
      modelsUI.sort = e.target.value; modelsUI.page = 1; searchHub();
    });
    // Fit & downloads filter the current results client-side
    document.getElementById('models-filter-fit').addEventListener('change', e => {
      modelsUI.fit = e.target.value; renderHubResults();
    });
    document.getElementById('models-filter-pulls').addEventListener('change', e => {
      modelsUI.minPulls = Number(e.target.value); renderHubResults();
    });
    document.getElementById('models-host-select').addEventListener('change', e => {
      modelsUI.hostId = e.target.value;
      loadSysinfo(modelsUI.hostId);
      loadLocalModels();
    });
    searchHub();
    initModelsEngineTabs();
  }
  // Basalt first when a Basalt manager is set up; the choice sticks while the page is open.
  showModelsEngine(modelsUI.engine || (managedEngines().length ? 'basalt' : 'ollama'));
  // Host selection always resets to Auto when the tab is (re-)activated.
  modelsUI.hostId = '';
  loadSysinfo('');
  loadHosts().then(() => {
    const sel = document.getElementById('models-host-select');
    sel.innerHTML = '<option value="">Auto</option>' +
      hosts.map(h => `<option value="${h.id}">${escHtml(h.name)}</option>`).join('');
    sel.value = '';
  });
  loadLocalModels();
}

// ── Models: Basalt ────────────────────────────────────────────────────────────
// The Basalt side of the Models page talks to the engine's Basalt manager
// (tools/basalt_manager.py on the GPU machine) through /api/engines/<id>/manager/*.
const basaltUI = { engine: null, status: null, catalog: null, downloads: [], fits: {}, busy: '',
                   pollTimer: null, error: '' };

function managedEngines() {
  return (settings.engines || []).filter(e => (e.manager || '').trim() && (e.base_url || '').trim())
    .map(e => ({ ...e, id: (e.id || e.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') }));
}

async function mgrApi(method, route, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(`/api/engines/${encodeURIComponent(basaltUI.engine.id)}/manager/${route}`, opts);
  let data = {};
  try { data = await r.json(); } catch (_) {}
  if (!r.ok) throw new Error(data.error || `${route}: HTTP ${r.status}`);
  return data;
}

function initModelsEngineTabs() {
  document.querySelectorAll('.models-engine-tab').forEach(btn =>
    btn.addEventListener('click', () => showModelsEngine(btn.dataset.engine)));
}

function showModelsEngine(engine) {
  modelsUI.engine = engine;
  document.querySelectorAll('.models-engine-tab').forEach(b => b.classList.toggle('active', b.dataset.engine === engine));
  const basalt = engine === 'basalt';
  for (const id of ['models-toolbar', 'models-filters', 'models-results'])
    document.getElementById(id).hidden = basalt;
  document.getElementById('models-basalt').hidden = !basalt;
  if (basalt) loadBasalt(); else { stopBasaltPoll(); loadLocalModels(); }
}

function stopBasaltPoll() {
  if (basaltUI.pollTimer) { clearInterval(basaltUI.pollTimer); basaltUI.pollTimer = null; }
}

async function loadBasalt(withCatalog = true) {
  const engines = managedEngines();
  basaltUI.engine = engines[0] || null;
  if (!basaltUI.engine) { renderBasalt(); return; }
  basaltUI.error = '';
  try {
    const [status, downloads] = await Promise.all([mgrApi('GET', 'status'), mgrApi('GET', 'downloads')]);
    basaltUI.status = status;
    basaltUI.downloads = downloads.downloads || [];
  } catch (e) {
    basaltUI.error = e.message;
  }
  renderBasalt();
  if (withCatalog && !basaltUI.error) {
    try { basaltUI.catalog = await mgrApi('GET', 'catalog'); } catch (e) { basaltUI.error = e.message; }
    renderBasalt();
  }
  stopBasaltPoll();
  if (basaltUI.downloads.some(d => ['starting', 'downloading'].includes(d.status))) {
    basaltUI.pollTimer = setInterval(pollBasaltDownloads, 2000);
  }
}

async function pollBasaltDownloads() {
  if (modelsUI.engine !== 'basalt' || !basaltUI.engine) { stopBasaltPoll(); return; }
  try {
    basaltUI.downloads = (await mgrApi('GET', 'downloads')).downloads || [];
  } catch (_) { return; }
  const running = basaltUI.downloads.some(d => ['starting', 'downloading'].includes(d.status));
  if (!running) { stopBasaltPoll(); loadBasalt(); return; }
  renderBasaltDownloads();
}

function fmtRate(bps) {
  if (!bps) return '';
  return bps >= 1e9 ? `${(bps / 1e9).toFixed(2)} GB/s` : `${Math.round(bps / 1e6)} MB/s`;
}

function basaltDefaultId(alias) { return `${basaltUI.engine.id}::${alias}`; }

function renderBasaltSidebar() {
  if (modelsUI.engine !== 'basalt') return;
  const packs = basaltUI.status?.packs || [];
  document.getElementById('models-installed-count').textContent = `(${packs.length})`;
  const list = document.getElementById('models-installed-list');
  list.innerHTML = packs.length ? packs.map(p => `
    <div class="installed-model">
      <div class="im-name" title="${escHtml(p.file)}">${p.alias ? modelBadgesHtml(basaltDefaultId(p.alias)) : escHtml(p.file)}</div>
      <div class="im-meta">${escHtml([p.params_label, fmtGB(p.bytes), p.active ? 'in Basalt' : 'not in Basalt'].filter(Boolean).join(' · '))}</div>
    </div>`).join('') : '<div class="models-empty">No Basalt models installed</div>';
}

function renderBasaltDownloads() {
  const box = document.getElementById('basalt-downloads');
  if (!box) return;
  const ds = basaltUI.downloads.filter(d => d.status !== 'done');
  box.hidden = !ds.length;
  box.innerHTML = ds.length ? `<h3>Downloads</h3>` + ds.map(d => {
    const pct = d.total ? Math.min(100, (d.bytes / d.total) * 100) : 0;
    const label = d.status === 'downloading'
      ? `${fmtGB(d.bytes)} of ${fmtGB(d.total)} · ${pct.toFixed(1)}% · ${fmtRate(d.bytes_per_s)}`
      : d.status === 'failed' ? `failed: ${d.error || ''}` : d.status;
    const canResume = ['failed', 'cancelled', 'paused'].includes(d.status) && d.repo;
    return `<div class="basalt-dl">
      <div class="basalt-dl-name">${escHtml(d.file)}</div>
      <div class="mc-progress-track"><div class="mc-progress-bar" style="width:${pct}%"></div></div>
      <div class="basalt-dl-meta">${escHtml(label)}
        ${['starting', 'downloading'].includes(d.status) ? `<button class="btn-sm" data-dl-cancel="${escHtml(d.file)}">Cancel</button>` : ''}
        ${canResume ? `<button class="btn-sm" data-dl-resume="${escHtml(d.file)}" data-repo="${escHtml(d.repo)}">Resume</button>` : ''}
      </div>
    </div>`;
  }).join('') : '';
  box.querySelectorAll('[data-dl-cancel]').forEach(b => b.addEventListener('click', () =>
    basaltAction(() => mgrApi('POST', 'downloads/cancel', { file: b.dataset.dlCancel }))));
  box.querySelectorAll('[data-dl-resume]').forEach(b => b.addEventListener('click', () =>
    basaltDownload(b.dataset.repo, b.dataset.dlResume)));
}

function fitHtml(file) {
  const f = basaltUI.fits[file];
  if (!f) return '';
  if (f.error) return `<span class="fit-badge fit-no">fit check failed: ${escHtml(f.error)}</span>`;
  const label = { yes: 'fits on the GPU', ram: 'fits, part in RAM', no: 'does not fit' }[f.verdict] || f.verdict;
  const cls = { yes: 'fit-gpu', ram: 'fit-cpu', no: 'fit-no' }[f.verdict] || '';
  return `<span class="fit-badge ${cls}" title="${escHtml(f.why || '')}">Basalt's check: ${escHtml(label)} at ${f.max_context / 1024}k context</span>`;
}

function renderBasalt() {
  const box = document.getElementById('models-basalt');
  if (!box) return;
  if (!basaltUI.engine) {
    box.innerHTML = `<div class="basalt-empty">
      <h3>No Basalt manager set up</h3>
      <p>Basalt runs models on NVIDIA RTX 50-series GPUs, much faster than Ollama. To download and switch its models here,
      run <code>tools/basalt_manager.py</code> next to Basalt on the GPU machine, then add its address
      (for example <code>http://gpu-pc:8081</code>) to the Basalt engine in <b>Settings → Engines</b>.</p></div>`;
    return;
  }
  const st = basaltUI.status;
  const b = st?.basalt || {};
  const engineState = b.status === 'unreachable' ? ['Basalt down', 'fit-no']
    : b.loading ? ['Basalt loading', 'fit-cpu'] : b.loaded ? ['Basalt up · model loaded', 'fit-gpu'] : ['Basalt up · idle', 'fit-gpu'];
  const chips = st ? [
    `<span class="hw-chip ${engineState[1]}">${engineState[0]}</span>`,
    st.gpu ? `<span class="hw-chip">${escHtml(st.gpu.name.replace('NVIDIA GeForce ', ''))} · ${(st.gpu.vram_mib / 1024).toFixed(0)} GB</span>` : '',
    `<span class="hw-chip">RAM ${(st.ram_bytes / 2 ** 30).toFixed(0)} GB</span>`,
    `<span class="hw-chip">Disk free ${fmtGB(st.disk_free)}</span>`,
  ].join('') : '';
  const def = settings.homeModel || '';
  const packs = st?.packs || [];
  const installed = packs.length ? packs.map(p => {
    const id = p.alias ? basaltDefaultId(p.alias) : '';
    const isDef = id && id === def;
    return `<div class="model-card basalt-pack">
      <div class="mc-head">
        <span class="mc-name">${p.alias ? modelBadgesHtml(id) : escHtml(p.file)}</span>
        ${isDef ? '<span class="cap-chip installed-chip">default model</span>' : ''}
      </div>
      <div class="mc-desc">${escHtml(p.file)} · ${fmtGB(p.bytes)} · ${p.active ? `in Basalt as <code>${escHtml(p.alias)}</code>` : 'downloaded, not in Basalt yet'}</div>
      <div class="mc-chips">${!p.alias && p.params_label ? `<span class="param-badge">${escHtml(p.params_label)}</span>` : ''} ${fitHtml(p.file)}</div>
      <div class="mc-actions basalt-actions">
        <button class="btn-sm" data-fit="${escHtml(p.file)}">Check fit</button>
        ${p.active
          ? `${isDef ? '' : `<button class="btn-sm" data-default="${escHtml(id)}">Make default</button>`}
             <button class="btn-sm" data-deactivate="${escHtml(p.alias)}">Remove from Basalt</button>`
          : `<button class="btn-sm btn-primary" data-activate="${escHtml(p.file)}">Use in Basalt</button>
             <button class="btn-sm btn-danger" data-delete="${escHtml(p.file)}">Delete file</button>`}
      </div>
    </div>`;
  }).join('') : '<div class="models-empty">No Basalt models installed yet. Download one below.</div>';

  const cat = basaltUI.catalog;
  const catalog = !cat ? '<div class="models-empty">Loading the catalog…</div>' : cat.models.map(m => {
    const files = (m.files || []).map(f => {
      const fitCls = f.fit === 'likely' ? 'fit-gpu' : f.fit === 'too_big' ? 'fit-no' : '';
      const fitLabel = f.fit === 'likely' ? 'likely fits' : f.fit === 'too_big' ? 'too big for this machine' : 'fit unknown';
      const dl = basaltUI.downloads.find(d => d.file === f.file && ['starting', 'downloading'].includes(d.status));
      const btn = f.installed ? '<span class="cap-chip installed-chip">installed</span>'
        : dl ? '<span class="cap-chip">downloading…</span>'
        : `<button class="btn-sm${f.fit === 'likely' ? ' btn-primary' : ''}" data-download="${escHtml(f.file)}" data-repo="${escHtml(m.repo)}" data-fit="${escHtml(f.fit)}">Download</button>`;
      return `<div class="basalt-file">
        <span class="basalt-file-name" title="${escHtml(f.file)}">${escHtml(f.file)}</span>
        <span class="basalt-file-size">${fmtGB(f.bytes)}</span>
        <span class="fit-badge ${fitCls}" title="${escHtml(f.fit_why || '')}">${fitLabel}</span>
        ${btn}
      </div>`;
    }).join('') || `<div class="mc-desc">No published pack${m.error ? ` (${escHtml(m.error)})` : ''}; see Basalt's guide <code>${escHtml(m.guide || '')}</code>.</div>`;
    const inputs = (m.input || []).map(i => `<span class="cap-chip">${escHtml(i)}</span>`).join('');
    return `<div class="model-card">
      <div class="mc-head">
        <span class="mc-name"><span class="engine-badge engine-basalt">Basalt</span>${escHtml(m.name)}</span>
        <span class="param-badge">${escHtml(m.params_label || 'size unknown')}</span>
      </div>
      <div class="mc-chips">${inputs}<span class="cap-chip">${escHtml(m.type)}</span>
        <span class="cap-chip">up to ${Math.round(m.maxContext / 1024)}k context</span></div>
      <div class="basalt-files">${files}</div>
    </div>`;
  }).join('');

  box.innerHTML = `
    <div class="basalt-head">
      <div><b>${escHtml(basaltUI.engine.name)}</b> <span class="tab-hint">${escHtml(basaltUI.engine.manager)}</span></div>
      <div class="basalt-chips">${chips}</div>
    </div>
    ${basaltUI.error ? `<div class="basalt-error">${escHtml(basaltUI.error)}</div>` : ''}
    ${basaltUI.busy ? `<div class="basalt-busy">${escHtml(basaltUI.busy)}</div>` : ''}
    <div id="basalt-downloads" hidden></div>
    <h3>Installed on ${escHtml(basaltUI.engine.name)}</h3>
    <p class="settings-hint">Basalt keeps one model loaded at a time: agents on different Basalt models make it swap models, which takes 7 to 15 seconds each time.</p>
    ${installed}
    <h3>Catalog</h3>
    <p class="settings-hint">Basalt's own model list with the packs on Hugging Face. "Likely fits" is a guess from the file size, GPU and RAM; after downloading, "Check fit" asks Basalt itself.</p>
    ${catalog}`;
  renderBasaltDownloads();
  renderBasaltSidebar();

  box.querySelectorAll('[data-download]').forEach(btn => btn.addEventListener('click', () => {
    if (btn.dataset.fit === 'too_big' && !confirm(`${btn.dataset.download} is probably too big for this machine. Download it anyway?`)) return;
    basaltDownload(btn.dataset.repo, btn.dataset.download);
  }));
  box.querySelectorAll('[data-fit]').forEach(btn => {
    if (btn.dataset.download) return;
    btn.addEventListener('click', async () => {
      const file = btn.dataset.fit;
      btn.disabled = true; btn.textContent = 'Checking…';
      try { basaltUI.fits[file] = await mgrApi('POST', 'fit', { file, max_context: 65536 }); }
      catch (e) { basaltUI.fits[file] = { error: e.message }; }
      renderBasalt();
    });
  });
  box.querySelectorAll('[data-activate]').forEach(btn => btn.addEventListener('click', () =>
    basaltAction(() => mgrApi('POST', 'activate', { file: btn.dataset.activate }),
                 'Adding it to Basalt and restarting Basalt…')));
  box.querySelectorAll('[data-deactivate]').forEach(btn => btn.addEventListener('click', () => {
    if (!confirm(`Remove ${btn.dataset.deactivate} from Basalt? Agents using it will stop working until you pick another model. The file stays on disk.`)) return;
    basaltAction(() => mgrApi('POST', 'deactivate', { alias: btn.dataset.deactivate }), 'Removing it and restarting Basalt…');
  }));
  box.querySelectorAll('[data-delete]').forEach(btn => btn.addEventListener('click', () => {
    if (!confirm(`Delete ${btn.dataset.delete} from the GPU machine's disk?`)) return;
    basaltAction(() => mgrApi('POST', 'delete', { file: btn.dataset.delete }));
  }));
  box.querySelectorAll('[data-default]').forEach(btn => btn.addEventListener('click', async () => {
    settings.homeModel = btn.dataset.default;
    await saveSettings().catch(() => {});
    renderBasalt();
  }));
}

async function basaltDownload(repo, file) {
  await basaltAction(() => mgrApi('POST', 'downloads', { repo, file }));
}

async function basaltAction(fn, busyText = '') {
  basaltUI.busy = busyText; basaltUI.error = '';
  renderBasalt();
  try { await fn(); } catch (e) { basaltUI.error = e.message; }
  basaltUI.busy = '';
  await loadBasalt(false);
  if (basaltUI.catalog) {
    try { basaltUI.catalog = await mgrApi('GET', 'catalog'); } catch (_) {}
    renderBasalt();
  }
  fetchModels();
}

async function loadSysinfo(hostId = '') {
  const requested = hostId;
  let sysinfo;
  try {
    const q = hostId ? `?host_id=${encodeURIComponent(hostId)}` : '';
    sysinfo = await api('GET', `/api/models/sysinfo${q}`);
  } catch { sysinfo = null; }
  if (modelsUI.hostId !== requested) return; // a newer host switch has already superseded this fetch
  modelsUI.sysinfo = sysinfo;
  const el = document.getElementById('models-hw-chips');
  const s = modelsUI.sysinfo;
  if (s && s.live) {
    el.innerHTML = `
      <span class="hw-chip" title="System memory">RAM ${s.ram_gb} GB</span>
      <span class="hw-chip" title="GPU memory — models up to ~${usableVramGB(s).toFixed(1)} GB run fully on GPU; the rest is headroom for KV cache and compute buffers">VRAM ${s.vram_gb} GB</span>
      ${s.disk_free_gb ? `<span class="hw-chip" title="Free disk space">Disk ${s.disk_free_gb} GB</span>` : ''}`;
  } else if (s && (s.os || s.gpu_arch)) {
    const osLabel  = s.os       ? HOST_OS_LABELS[s.os]       : 'Unknown';
    const gpuLabel = s.gpu_arch ? HOST_GPU_LABELS[s.gpu_arch] : 'Unknown';
    el.innerHTML = `<span class="hw-chip" title="Could not fetch live specs over SSH">${escHtml(osLabel)} · ${escHtml(gpuLabel)} — live specs unavailable</span>`;
  } else if (s) {
    el.innerHTML = `<span class="hw-chip">Specs unknown for this host</span>`;
  } else {
    el.innerHTML = '';
  }
  renderHubResults(); // fit-tier badges depend on sysinfo — refresh now that it changed
}

async function loadLocalModels() {
  let data;
  try {
    const q = modelsUI.hostId ? `?host_id=${encodeURIComponent(modelsUI.hostId)}` : '';
    data = await api('GET', `/api/models/local${q}`);
  } catch { data = { models: [] }; }
  modelsUI.installed = data.models || [];
  if (modelsUI.engine === 'basalt') return;   // the sidebar shows Basalt's packs then
  document.getElementById('models-installed-count').textContent = `(${modelsUI.installed.length})`;
  const list = document.getElementById('models-installed-list');
  if (!modelsUI.installed.length) {
    list.innerHTML = '<div class="models-empty">No models installed</div>';
    return;
  }
  list.innerHTML = modelsUI.installed.map(m => {
    const d = m.details || {};
    const meta = [tidyParams(d.parameter_size), d.quantization_level, fmtGB(m.size)].filter(Boolean).join(' · ');
    return `<div class="installed-model">
      <div class="im-name" title="${escHtml(m.name)}">${escHtml(m.name)}</div>
      <div class="im-meta">${escHtml(meta)}</div>
      <button class="im-delete" data-name="${escHtml(m.name)}" title="Delete model">✕</button>
    </div>`;
  }).join('');
  list.querySelectorAll('.im-delete').forEach(btn =>
    btn.addEventListener('click', () => deleteModel(btn.dataset.name)));
}

function fmtGB(bytes) {
  if (!bytes) return '';
  const gb = bytes / 1e9;
  return gb >= 1 ? gb.toFixed(1) + ' GB' : Math.round(bytes / 1e6) + ' MB';
}

// "8b" → 8, "1.5b" → 1.5, "8x7b" → 56, "540m" → 0.54; null if unparseable
function parseParamsB(s) {
  const m = String(s).toLowerCase().match(/^([\d.]+)(?:x([\d.]+))?([bm])$/);
  if (!m) return null;
  const n = parseFloat(m[1]) * (m[2] ? parseFloat(m[2]) : 1);
  return m[3] === 'm' ? n / 1000 : n;
}

// Rough Q4_K_M download size from parameter count (measured: qwen3.x 27b = 17.4 GB → 0.64 GB/B)
function estSizeGB(paramsB) { return paramsB == null ? null : paramsB * 0.65; }

// Weights alone filling VRAM is not enough for a full-GPU load: the KV cache,
// flash-attention compute buffers and the CUDA context need room too, and
// nvidia-smi's MiB total inflates to decimal GB (a "16 GB" card reports 17.1).
// 2026-07-07: a 17.4 GB model on that card OOMed mid-generation with 1.2 GB
// free. 15% headroom (~2.6 GB at 16 GB) covers the num_ctx tiers worker.py
// picks for each VRAM class.
function usableVramGB(s) { return (s.vram_gb || 0) * 0.85; }

function fitTier(gb) {
  const s = modelsUI.sysinfo;
  if (gb == null || !s || !s.ram_gb) return null;
  if (s.vram_gb && gb <= usableVramGB(s)) return { cls: 'fit-gpu', dot: '◉', label: 'GPU fit' };
  if (gb <= s.ram_gb * 0.65)              return { cls: 'fit-cpu', dot: '◎', label: 'CPU fit' };
  return { cls: 'fit-no', dot: '✕', label: 'Too large' };
}

// "212.3K" / "1.2M" / "5,741" → number; 0 if unparseable
function parsePulls(s) {
  const m = String(s).replace(/,/g, '').match(/^([\d.]+)([KM])?$/i);
  return m ? parseFloat(m[1]) * ({ K: 1e3, M: 1e6 }[(m[2] || '').toUpperCase()] || 1) : 0;
}

// Best estimated fit across a card's advertised sizes: 'gpu' | 'cpu' | null
function bestCardFit(m) {
  let best = null;
  for (const s of m.sizes) {
    const t = fitTier(estSizeGB(parseParamsB(s)));
    if (!t) continue;
    if (t.cls === 'fit-gpu') return 'gpu';
    if (t.cls === 'fit-cpu') best = 'cpu';
  }
  return best;
}

function passesLocalFilters(m) {
  if (modelsUI.minPulls && parsePulls(m.pulls) < modelsUI.minPulls) return false;
  if (modelsUI.fit && modelsUI.sysinfo) {
    const f = bestCardFit(m);
    if (modelsUI.fit === 'gpu'  && f !== 'gpu') return false;
    if (modelsUI.fit === 'fits' && !f)          return false;
  }
  return true;
}

async function searchHub() {
  const box = document.getElementById('models-results');
  box.innerHTML = '<div class="models-empty">Searching…</div>';
  let data;
  try {
    const qs = new URLSearchParams({ q: modelsUI.query, p: modelsUI.page });
    if (modelsUI.cap)  qs.set('c', modelsUI.cap);
    if (modelsUI.sort) qs.set('o', modelsUI.sort);
    data = await api('GET', `/api/models/search?${qs}`);
  } catch (e) {
    box.innerHTML = `<div class="models-empty">Search failed: ${escHtml(e.message)}</div>`;
    return;
  }
  modelsUI.results = data.models || [];
  renderHubResults();
}

function renderHubResults() {
  const box = document.getElementById('models-results');
  const installedBases = new Set(modelsUI.installed.map(m => m.name.split(':')[0]));
  const visible = modelsUI.results.filter(passesLocalFilters);
  const hidden = modelsUI.results.length - visible.length;
  document.getElementById('models-filter-note').textContent =
    hidden ? `${hidden} hidden by filters` : '';
  const cards = visible.map(m => {
    const sizeChips = m.sizes.map(s => {
      const t = fitTier(estSizeGB(parseParamsB(s)));
      return `<span class="size-chip ${t ? t.cls : ''}" title="${t ? t.label + ' (estimated)' : ''}">${escHtml(s)}</span>`;
    }).join('');
    const caps = m.capabilities.map(c => `<span class="cap-chip">${escHtml(c)}</span>`).join('');
    const inst = installedBases.has(m.name) ? '<span class="cap-chip installed-chip">installed</span>' : '';
    return `<div class="model-card" data-name="${escHtml(m.name)}">
      <div class="mc-head">
        <span class="mc-name">${escHtml(m.name)}</span>
        <span class="mc-pulls">${escHtml(m.pulls)} pulls</span>
      </div>
      <div class="mc-desc">${escHtml(m.description)}</div>
      <div class="mc-chips">${sizeChips}${caps}${inst}</div>
      <div class="mc-tags" hidden></div>
      <div class="mc-actions">
        <button class="mc-expand">Tags &amp; install ▾</button>
        <div class="mc-progress" hidden>
          <div class="mc-progress-track"><div class="mc-progress-bar"></div></div>
          <span class="mc-progress-label"></span>
        </div>
      </div>
    </div>`;
  }).join('');
  box.innerHTML = (cards || `<div class="models-empty">${hidden ? 'All results on this page hidden by filters' : 'No results'}</div>`) + `
    <div class="models-pager">
      <button id="models-prev" ${modelsUI.page <= 1 ? 'disabled' : ''}>← Prev</button>
      <span>Page ${modelsUI.page}</span>
      <button id="models-next" ${modelsUI.results.length < 10 ? 'disabled' : ''}>Next →</button>
    </div>`;
  box.querySelectorAll('.mc-expand').forEach(btn =>
    btn.addEventListener('click', () => toggleTags(btn.closest('.model-card'))));
  document.getElementById('models-prev').addEventListener('click', () => {
    if (modelsUI.page > 1) { modelsUI.page--; searchHub(); }
  });
  document.getElementById('models-next').addEventListener('click', () => {
    modelsUI.page++; searchHub();
  });
}

async function toggleTags(card) {
  const tagsEl = card.querySelector('.mc-tags');
  if (!tagsEl.hidden) { tagsEl.hidden = true; return; }
  tagsEl.hidden = false;
  if (tagsEl.dataset.loaded) return;
  tagsEl.innerHTML = '<div class="models-empty">Loading tags…</div>';
  let data;
  try {
    data = await api('GET', `/api/models/tags?name=${encodeURIComponent(card.dataset.name)}`);
  } catch (e) {
    tagsEl.innerHTML = `<div class="models-empty">Failed to load tags: ${escHtml(e.message)}</div>`;
    return;
  }
  tagsEl.dataset.loaded = '1';
  const installedSet = new Set(modelsUI.installed.map(m => m.name));
  tagsEl.innerHTML = (data.tags || []).map(t => {
    const fit = fitTier(t.size_gb);
    const tooLarge = fit && fit.cls === 'fit-no';
    return `<div class="tag-row">
      <span class="tag-name">${escHtml(t.tag)}</span>
      <span class="tag-meta">${t.size_gb != null ? t.size_gb.toFixed(1) + ' GB' : ''}${t.context ? ' · ' + escHtml(t.context) + ' ctx' : ''}</span>
      ${fit ? `<span class="fit-badge ${fit.cls}">${fit.dot} ${fit.label}</span>` : ''}
      ${installedSet.has(t.tag)
        ? '<span class="fit-badge fit-gpu">✓ installed</span>'
        : `<button class="tag-install" data-tag="${escHtml(t.tag)}" ${tooLarge ? 'disabled title="Exceeds available memory"' : ''}>↓ Install</button>`}
    </div>`;
  }).join('') || '<div class="models-empty">No tags found</div>';
  tagsEl.querySelectorAll('.tag-install').forEach(btn =>
    btn.addEventListener('click', () => installModel(btn.dataset.tag, card)));
}

async function installModel(name, card) {
  const prog  = card.querySelector('.mc-progress');
  const bar   = card.querySelector('.mc-progress-bar');
  const label = card.querySelector('.mc-progress-label');
  prog.hidden = false;
  prog.classList.remove('failed');
  bar.style.width = '0%';
  label.textContent = `${name} — starting…`;
  card.querySelectorAll('.tag-install').forEach(b => b.disabled = true);
  let ok = false;
  try {
    const resp = await fetch('/api/models/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, hostId: modelsUI.hostId }),
    });
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.error) throw new Error(ev.error);
        if (ev.total && ev.completed != null) {
          const pct = Math.round(ev.completed / ev.total * 100);
          bar.style.width = pct + '%';
          label.textContent = `${name} — ${pct}% (${fmtGB(ev.completed)} / ${fmtGB(ev.total)})`;
        } else if (ev.status) {
          label.textContent = `${name} — ${ev.status}`;
          if (ev.status === 'success') ok = true;
        }
      }
    }
    if (ok) {
      bar.style.width = '100%';
      label.textContent = `${name} — installed ✓`;
      loadLocalModels();
    } else {
      prog.classList.add('failed');
      label.textContent = `${name} — pull ended without success`;
    }
  } catch (e) {
    prog.classList.add('failed');
    label.textContent = `${name} — failed: ${e.message}`;
  } finally {
    card.querySelectorAll('.tag-install').forEach(b => b.disabled = false);
  }
}

async function deleteModel(name) {
  if (!confirm(`Delete model ${name}?`)) return;
  const q = modelsUI.hostId ? `&host_id=${encodeURIComponent(modelsUI.hostId)}` : '';
  try { await api('DELETE', `/api/models?name=${encodeURIComponent(name)}${q}`); }
  catch (e) { alert('Delete failed: ' + e.message); }
  loadLocalModels();
}

// ── Hosts ─────────────────────────────────────────────────────────────────

async function loadHosts() {
  try { hosts = await api('GET', '/api/hosts'); }
  catch (_) { hosts = []; }
}

function stopHostsPolling() {
  if (hostsPollTimer) { clearInterval(hostsPollTimer); hostsPollTimer = null; }
}

async function checkAllHosts() {
  sshCheckStatus = {};
  try {
    hostStatus = await api('POST', '/api/hosts/check');
    for (const h of hosts) {
      const mac = hostStatus[h.id] && hostStatus[h.id].mac;
      if (mac) h.mac = mac;
      const gpuName = hostStatus[h.id] && hostStatus[h.id].gpuName;
      if (gpuName) h.gpuName = gpuName;
    }
  } catch (_) { /* keep last known status */ }
}

function initHosts() {
  if (!hostsUI.inited) {
    hostsUI.inited = true;
    document.getElementById('hosts-add-btn').addEventListener('click', () => openHostForm(null));
    document.getElementById('host-form-cancel-btn').addEventListener('click', closeHostForm);
    document.getElementById('host-form-save-btn').addEventListener('click', saveHostFromForm);
  }
  stopHostsPolling();
  loadHosts().then(async () => {
    await checkAllHosts();
    renderHostList();
    hostsPollTimer = setInterval(async () => { await checkAllHosts(); renderHostList(); }, 10000);
  });
}

function renderHostList() {
  const grid = document.getElementById('hosts-grid');
  if (!hosts.length) {
    grid.innerHTML = '<p class="empty-state">No hosts yet — add one to get started.</p>';
    return;
  }
  grid.innerHTML = hosts.map(h => {
    const st = hostStatus[h.id] || { online: false, ollamaRunning: false, modelCount: 0 };
    const dotClass    = st.ollamaRunning ? 'host-dot-green' : st.online ? 'host-dot-yellow' : 'host-dot-gray';
    const statusCls   = st.ollamaRunning ? 'up' : st.online ? 'down' : 'offline';
    const statusLabel = st.ollamaRunning ? `Ollama up · ${st.modelCount}` : st.online ? 'Ollama down' : 'Offline';
    const osLabel  = h.os      ? HOST_OS_LABELS[h.os]   : 'Unknown';
    const gpuLabel = h.gpuName || (h.gpuArch ? HOST_GPU_LABELS[h.gpuArch] : 'Unknown');
    const capLabel = HOST_CAPACITY_LABELS[h.capacity] || 'Full';
    const ssh = sshCheckStatus[h.id];
    const sshPending = !!(ssh && ssh.pending);
    const sshPill = (ssh && !ssh.pending)
      ? `<span class="host-pill ${ssh.ok ? 'host-pill-up' : 'host-pill-fail'}">${ssh.ok ? 'SSH OK' : 'SSH failed'}</span>`
      : '';
    return `<div class="host-card host-card-${statusCls}" data-id="${h.id}">
      <div class="host-card-top">
        <span class="host-dot ${dotClass}"></span>
        <span class="host-name">${escHtml(h.name)}</span>
        <span class="host-pill host-pill-${statusCls}">${escHtml(statusLabel)}</span>
        ${(st.engines || []).map(e => `<span class="host-pill ${e.up ? 'host-pill-up' : 'host-pill-down'}">${escHtml(e.name)} ${e.up ? (e.loaded ? 'up · loaded' : 'up') : 'down'}</span>`).join('')}
      </div>
      <div class="host-ip">${escHtml(h.ip)}:${h.ollamaPort}</div>
      <div class="host-mac">${h.mac ? escHtml(h.mac) : 'No MAC saved'}</div>
      <div class="host-os-gpu">${osLabel} · ${gpuLabel} · ${capLabel}</div>
      <div class="host-actions">
        <button class="btn-sm host-prio-up" title="Higher priority">↑</button>
        <button class="btn-sm host-prio-down" title="Lower priority">↓</button>
        <button class="btn-sm host-wake-btn" ${(st.online || !h.mac) ? 'disabled' : ''}>Wake</button>
        <button class="btn-sm host-ssh-btn" ${sshPending ? 'disabled' : ''}>${sshPending ? 'Checking…' : 'Check SSH'}</button>
        ${sshPill}
        <button class="btn-sm host-edit-btn">Edit</button>
        <button class="btn-sm host-delete-btn">Delete</button>
      </div>
    </div>`;
  }).join('');

  grid.querySelectorAll('.host-prio-up').forEach(b =>
    b.addEventListener('click', e => moveHostPriority(e.target.closest('.host-card').dataset.id, -1)));
  grid.querySelectorAll('.host-prio-down').forEach(b =>
    b.addEventListener('click', e => moveHostPriority(e.target.closest('.host-card').dataset.id, 1)));
  grid.querySelectorAll('.host-wake-btn').forEach(b =>
    b.addEventListener('click', e => wakeHost(e.target.closest('.host-card').dataset.id)));
  grid.querySelectorAll('.host-ssh-btn').forEach(b =>
    b.addEventListener('click', e => checkSsh(e.target.closest('.host-card').dataset.id)));
  grid.querySelectorAll('.host-edit-btn').forEach(b =>
    b.addEventListener('click', e => openHostForm(e.target.closest('.host-card').dataset.id)));
  grid.querySelectorAll('.host-delete-btn').forEach(b =>
    b.addEventListener('click', e => deleteHost(e.target.closest('.host-card').dataset.id)));
}

async function moveHostPriority(id, dir) {
  const idx = hosts.findIndex(h => h.id === id);
  const swapIdx = idx + dir;
  if (idx < 0 || swapIdx < 0 || swapIdx >= hosts.length) return;
  [hosts[idx], hosts[swapIdx]] = [hosts[swapIdx], hosts[idx]];
  renderHostList();
  await api('POST', '/api/hosts/reorder', { order: hosts.map(h => h.id) }).catch(() => {});
}

function openHostForm(id) {
  hostsEditingId = id;
  const h = id ? hosts.find(x => x.id === id) : null;
  document.getElementById('host-form-name').value = h ? h.name : '';
  document.getElementById('host-form-ip').value   = h ? h.ip : '';
  document.getElementById('host-form-mac').value  = h ? (h.mac || '') : '';
  document.getElementById('host-form-os').value       = h ? (h.os || '') : '';
  document.getElementById('host-form-gpu').value      = h ? (h.gpuArch || '') : '';
  document.getElementById('host-form-ssh-user').value = h ? h.sshUser : 'viktor';
  document.getElementById('host-form-capacity').value = h ? (h.capacity || 'full') : 'full';
  document.getElementById('hosts-add-form').hidden = false;
}

function closeHostForm() {
  hostsEditingId = null;
  document.getElementById('hosts-add-form').hidden = true;
}

async function saveHostFromForm() {
  const name    = document.getElementById('host-form-name').value.trim();
  const ip      = document.getElementById('host-form-ip').value.trim();
  const mac     = document.getElementById('host-form-mac').value.trim();
  const os      = document.getElementById('host-form-os').value;
  const gpuArch = document.getElementById('host-form-gpu').value;
  const sshUser = document.getElementById('host-form-ssh-user').value.trim() || 'viktor';
  const capacity = document.getElementById('host-form-capacity').value;
  if (!name || !ip) { alert('Name and IP are required'); return; }
  if (!os || !gpuArch) { alert('OS and GPU architecture are required'); return; }
  if (hostsEditingId) {
    const h = hosts.find(x => x.id === hostsEditingId);
    await api('PUT', `/api/hosts/${hostsEditingId}`,
      { name, ip, mac, ollamaPort: h.ollamaPort, enabled: h.enabled, os, gpuArch, sshUser, capacity }).catch(() => {});
  } else {
    await api('POST', '/api/hosts', { id: uid(), name, ip, mac, ollamaPort: 11434, os, gpuArch, sshUser, capacity }).catch(() => {});
  }
  closeHostForm();
  await loadHosts();
  await checkAllHosts();
  renderHostList();
}

async function deleteHost(id) {
  if (!confirm('Delete this host?')) return;
  await api('DELETE', `/api/hosts/${id}`).catch(() => {});
  hosts = hosts.filter(h => h.id !== id);
  delete hostStatus[id];
  renderHostList();
}

async function wakeHost(id) {
  try { await api('POST', `/api/hosts/${id}/wake`); }
  catch (e) { alert('Wake failed: ' + e.message); }
}

async function checkSsh(id) {
  sshCheckStatus[id] = { pending: true };
  renderHostList();
  try {
    const res = await api('POST', `/api/hosts/${id}/check-ssh`);
    sshCheckStatus[id] = { ok: res.ok, ts: Date.now() };
    if (res.mac || res.gpuName) {
      const h = hosts.find(x => x.id === id);
      if (h) {
        if (res.mac) h.mac = res.mac;
        if (res.gpuName) h.gpuName = res.gpuName;
      }
    }
  } catch (e) {
    sshCheckStatus[id] = { ok: false, ts: Date.now() };
  }
  renderHostList();
}

init();
