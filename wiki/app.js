/* ================================================================
   PrismWiki — Frontend Application
   Vanilla JS SPA with D3.js knowledge graph
   ================================================================ */

'use strict';

const API = '/wiki/api';

// ── Active SSE streams ─────────────────────────────────────────────
// Tracks job IDs that currently have a live _streamJob running.
// Prevents duplicate streams when renderWorkbench auto-reconnects.
const _activeStreams = new Set();

// ── State ──────────────────────────────────────────────────────────
let state = {
  repos:         [],
  activeRepo:    null,   // repo directory name (for API calls)
  activeRepoId:  null,   // immutable UUID — used for ALL client-side isolation
  activeView:    'wiki',

  pages:         [],
  activePage:    null,
  pageData:      null,
  missingPage:   null,   // {path, name} when a wiki-link target doesn't exist
  editMode:      false,
  editContent:   '',
  searchResults: null,

  graphData:     null,
  graphRendered: false,

  materials:         [],
  jobs:              [],
  interruptedJobs:   [],  // jobs with status='interrupted' from server restart
  selectedMaterials: new Set(),
  logDrawerJobId:    null,
  logDrawerLogs:     [],

  // Compile / normalize monitor
  matFilter:       'all',  // all | unprocessed | ready | running | done | error
  jobMessages:     {},     // jobId -> latest log/progress message string
  jobStartTimes:   {},     // jobId -> Date.now() at submission

  // Three-column pipeline
  selectedMaterial:  null, // mat_path of selected RAW file (Col 1)
  selectedProcessed: null, // mat_path of selected PROCESSED file (Col 2)
  processedContent:  null, // string content of processed/ file
  processedEdited:   false,
  routePlan:         null, // {update:[{path,title}], create:[{path,title}], reasoning}
  routeLoading:      false,
  wbShowResult:      false, // show compile result in workbench

  // Single-task mode: no multi-select

  // Material sort (RAW + PROCESSED linked)
  matSortBy:  'time', // 'time' | 'name'
  matSortDir: 'desc', // 'asc'  | 'desc' — default newest first

  // v2: Prism Agent
  agentMessages:   [],
  agentStreaming:  false,
  lintReport:      null,
  lintHistory:     [],
  lintRunning:     false,
  lintPhase:       null,   // 'start'|'layer1'|'layer2'|'computing'|'done'|'error'
  lintLayer1:      null,
  lintLayer2:      null,
  lintDeepRunning: false,
  lintDeepFindings:[],
  lintDeepSummary: null,
  aiConfig:        null,

  // Page name → full path index (rebuilt whenever state.pages changes)
  pageNameIndex:   {},      // { "页面名": "pages/一级/页面名.md", ... }
};

function set(patch) {
  Object.assign(state, patch);
  // Auto-rebuild page name index whenever pages list changes
  if ('pages' in patch) {
    state.pageNameIndex = _buildPageNameIndex(state.pages);
  }
  requestAnimationFrame(render);
}

// ── HTTP ───────────────────────────────────────────────────────────
const http = {
  async get(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },
  async post(url, body) {
    const r = await fetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },
  async put(url, body) {
    const r = await fetch(url, { method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },
  async del(url, body) {
    const opts = { method:'DELETE' };
    if (body) { opts.headers = {'Content-Type':'application/json'}; opts.body = JSON.stringify(body); }
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  },
};

const api = {
  repos:       ()        => http.get(`${API}/repos`),
  createRepo:  (n,d,tpl) => http.post(`${API}/repos`, {name:n, description:d, schema_template:tpl||'general'}),
  deleteRepo:  (r)       => http.del(`${API}/repos/${r}`),

  pages:       (r)       => http.get(`${API}/repos/${r}/pages`),
  page:        (r,p)     => http.get(`${API}/repos/${r}/page?path=${enc(p)}`),
  createPage:  (r,p,c,t) => http.post(`${API}/repos/${r}/page`, {path:p, content:c||'', title:t||''}),
  updatePage:  (r,p,c)   => http.put(`${API}/repos/${r}/page?path=${enc(p)}`, {content:c}),
  deletePage:  (r,p)     => http.del(`${API}/repos/${r}/page?path=${enc(p)}`),
  search:      (r,q)     => http.get(`${API}/repos/${r}/search?q=${enc(q)}`),

  graph:       (r,rb)    => http.get(`${API}/repos/${r}/graph${rb?'?rebuild=1':''}`),
  materials:   (r)       => http.get(`${API}/repos/${r}/materials`),
  jobs:        (r)       => http.get(`${API}/repos/${r}/jobs`),
  compile:           (r,p)      => http.post(`${API}/repos/${r}/compile`, {material_path:p}),
  compileBatch:      (r,paths)  => http.post(`${API}/repos/${r}/compile/batch`, {material_paths:paths}),
  compileStreamUrl:  (r,jid)    => `${API}/repos/${r}/compile/${jid}/stream`,
  cancelJob:         (r,jid)    => http.post(`${API}/repos/${r}/compile/${jid}/cancel`, {}),
  normalize:         (r,p)      => http.post(`${API}/repos/${r}/normalize`, {material_path:p}),
  normalizeBatch:    (r,paths)  => http.post(`${API}/repos/${r}/normalize/batch`, {material_paths:paths}),
  getProcessed:      (r,p)      => http.get(`${API}/repos/${r}/processed?path=${enc(p)}`),
  saveProcessed:     (r,p,c)    => http.put(`${API}/repos/${r}/processed`, {path:p, content:c}),
  approveProcessed:  (r,p)      => http.post(`${API}/repos/${r}/processed/approve`, {material_path:p}),
  routePreview:      (r,p)      => http.post(`${API}/repos/${r}/compile/route`, {material_path:p}),
  deleteMaterial:    (r,p)      => http.del(`${API}/repos/${r}/materials`, {path:p}),
  upload: (r, file, onProgress) => {
    return new Promise((resolve, reject) => {
      const fd = new FormData();
      fd.append('file', file);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API}/repos/${r}/upload`);
      if (onProgress) {
        xhr.upload.addEventListener('progress', e => {
          if (e.lengthComputable) onProgress(e.loaded / e.total);
        });
      }
      xhr.onload = () => {
        try { resolve(JSON.parse(xhr.responseText)); }
        catch { reject(new Error('Upload response parse error')); }
      };
      xhr.onerror = () => reject(new Error('Upload network error'));
      xhr.send(fd);
    });
  },

  // v2 – AI Config
  aiConfig:  {
    get:    (r)    => http.get(`${API}/repos/${r}/ai-config`),
    update: (r,c)  => http.put(`${API}/repos/${r}/ai-config`, c),
  },
  generateSchema: (r) => http.post(`${API}/repos/${r}/agent/generate-schema`, {}),
  // v2 – Vector index
  vector: {
    stats:   (r) => http.get(`${API}/repos/${r}/vector/stats`),
    reindex: (r) => http.post(`${API}/repos/${r}/vector/reindex`, {}),
  },
  // v2 – Agent conversation history (stored in repo .meta, persists across reinstalls)
  agentHistory: {
    get:  (r)    => http.get(`${API}/repos/${r}/agent-history`),
    save: (r,ms) => http.put(`${API}/repos/${r}/agent-history`, { messages: ms }),
  },
  // v2 – Prism Agent
  agent: {
    lint:        (r)           => fetch(`${API}/repos/${r}/agent/lint`, {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),
    lintCached:  (r)           => http.get(`${API}/repos/${r}/agent/lint/cached`),
    lintAddIndex:(r,path)      => http.post(`${API}/repos/${r}/agent/lint/add-to-index`, {page_path:path}),
    lintExpand:  (r,path)      => http.post(`${API}/repos/${r}/agent/lint/expand-page`, {page_path:path}),
    lintCreate:  (r,title)     => http.post(`${API}/repos/${r}/agent/lint/create-page`, {title}),
    lintBulkFix: (r,types)     => http.post(`${API}/repos/${r}/agent/lint/bulk-fix`, {fix_types:types}),
    lintIgnore:       (r,concept) => http.post(`${API}/repos/${r}/agent/lint/ignore`, {concept}),
    lintNormalizeLinks:(r)        => http.post(`${API}/repos/${r}/agent/lint/normalize-links`, {}),
    lintDeep:    (r)           => fetch(`${API}/repos/${r}/agent/lint/deep`, {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}),
    saveQA:    (r,c,t,pages)  => http.post(`${API}/repos/${r}/agent/save-qa`,
                                   {content:c, title:t, source_pages: pages||[]}),
    confirmQA: (r,q,a,pages)  => http.post(`${API}/repos/${r}/agent/confirm-qa`,
                                   {question:q, answer:a, source_pages: pages||[]}),
    submitCorrection: (r,body) => http.post(`${API}/repos/${r}/agent/submit-correction`, body),
    quickSearch: (r, q) => http.get(`${API}/repos/${r}/agent/quick-search?q=${enc(q)}`),
    opsLog:      (r, limit = 50) => http.get(`${API}/repos/${r}/agent/ops-log?limit=${limit}`),
    chat: (r, instr, history, signal, mentionedPages) => fetch(
      `${API}/repos/${encodeURIComponent(r)}/agent/chat`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({instruction:instr, history: history||[], mentioned_pages: mentionedPages||[]}),
        signal,
      }),
  },
};

const enc = encodeURIComponent;

// ── @ Mention state (module-level, not persisted) ──────────────────
let _mentionCtx        = { open: false, query: '', startIdx: -1 };
let _mentionedPages    = [];      // paths currently tagged in input
let _mentionResults    = [];      // search results for dropdown

// ── Feedback panel state ───────────────────────────────────────────
let _feedbackPanel = { open: false, text: '', pages: [] };
let _opsLogOpen    = false;
let _opsLogData    = null; // cached ops log records

// ── Actions ────────────────────────────────────────────────────────
const actions = {

  async init() {
    try {
      const d = await api.repos();
      const repos = d.repos || [];
      set({ repos, initialized: true });
      if (repos.length > 0) {
        const lastRepo = localStorage.getItem('prism_last_repo');
        const target = lastRepo && repos.find(r => r.name === lastRepo)
          ? lastRepo
          : repos[0].name;
        await actions.selectRepo(target);
      }
    } catch(e) {
      set({ initialized: true });
    }
  },

  async selectRepo(name) {
    // Fetch repo info first to get the immutable UUID (sandbox ID)
    let repoId = null;
    try {
      const ri = state.repos.find(r => r.name === name);
      repoId = ri?.id || null;
      if (!repoId) {
        // Fallback: fetch from server (handles backfill for old repos)
        const d = await api.repos();
        const found = (d.repos || []).find(r => r.name === name);
        repoId = found?.id || null;
      }
    } catch(_) {}

    try { localStorage.setItem('prism_last_repo', name); } catch(_) {}
    set({ activeRepo: name, activeRepoId: repoId,
          pages:[], activePage:null, pageData:null, graphData:null,
          graphRendered:false, aiConfig:null,
          agentMessages: [], lintReport: null, lintHistory: [],
          lintRunning: false, lintPhase: null, lintLayer1: null, lintLayer2: null,
          // Reset all per-repo tab state so stale data from previous repo is never shown
          materials: [], jobs: [], interruptedJobs: [],
          selectedMaterial: null, selectedProcessed: null,
          processedContent: null, processedEdited: false,
          routePlan: null, routeLoading: false, wbShowResult: false,
          logDrawerJobId: null, logDrawerLogs: [],
          jobMessages: {}, jobStartTimes: {},
          matFilter: 'all',
        });

    // Load pages, graph, and agent history together
    const [pd, gd, histData] = await Promise.all([
      api.pages(name).catch(()=>({pages:[]})),
      api.graph(name).catch(()=>({nodes:[],edges:[]})),
      api.agentHistory.get(name).catch(()=>({history:[]})),
    ]);

    const savedMsgs = histData.history || [];

    // Restore evalState from the last unfinished eval message (for badge + apply() to work)
    const lastEval = [...savedMsgs].reverse().find(m => m.role === 'eval');
    if (lastEval) {
      evalState.currentEvalId = lastEval.evalId;
      evalState.items         = lastEval.items   || [];
      evalState.reviews       = lastEval.reviews || {};
    }
    set({ pages: pd.pages||[], graphData: gd, agentMessages: savedMsgs });
    actions.loadAIConfig();
    actions.loadCachedLint();
    if (state.activeView === 'materials') actions.loadMaterials();
    if (state.activeView === 'graph') {
      set({ graphRendered: false });
      api.graph(name).then(gd2 => { set({ graphData: gd2 }); setTimeout(() => drawGraph(gd2), 30); }).catch(()=>{});
    }
  },

  async loadPage(path) {
    if (!state.activeRepo) return;
    try {
      const d = await api.page(state.activeRepo, path);
      set({ activePage: path, pageData: d.page, editMode: false, editContent: '',
            activeView: 'wiki', missingPage: null });
    } catch(e) {
      // 404 or other error → show "page not found" ghost view instead of a toast
      const pageName = path.split('/').pop().replace(/\.md$/, '');
      set({ activePage: path, pageData: null, editMode: false, editContent: '',
            activeView: 'wiki', missingPage: { path, name: pageName } });
    }
  },

  async createMissingPage(path, name) {
    if (!state.activeRepo) return;
    const title = name || path.split('/').pop().replace(/\.md$/, '');
    const initContent = `# ${title}\n\n> 此页面由跨链接引用创建，请补充内容。\n\n`;
    try {
      await api.createPage(state.activeRepo, path, initContent, title);
      const [pd, gd] = await Promise.all([
        api.pages(state.activeRepo).catch(() => ({ pages: [] })),
        api.graph(state.activeRepo).catch(() => ({ nodes: [], edges: [] })),
      ]);
      set({ pages: pd.pages || [], graphData: gd, graphRendered: false });
      // Now load the newly created page
      const d = await api.page(state.activeRepo, path);
      set({ activePage: path, pageData: d.page, editMode: true,
            editContent: initContent, missingPage: null });
      toast('success', `已创建页面：${title}`);
    } catch (e) {
      toast('error', '创建失败：' + e.message);
    }
  },

  async openPage(path) {
    // Navigate from materials tab to a specific wiki page
    if (!state.activeRepo) return;
    try {
      const d = await api.page(state.activeRepo, path);
      set({ activePage: path, pageData: d.page, editMode: false, editContent: '', activeView: 'wiki' });
      toast('success', `已跳转到：${path.split('/').pop().replace('.md','')}`);
    } catch(e) { toast('error', '页面不存在：' + path); }
  },

  async savePage() {
    if (!state.activeRepo || !state.activePage) return;
    try {
      await api.updatePage(state.activeRepo, state.activePage, state.editContent);
      const [pd, gd, page] = await Promise.all([
        api.pages(state.activeRepo).catch(()=>({pages:[]})),
        api.graph(state.activeRepo).catch(()=>({nodes:[],edges:[]})),
        api.page(state.activeRepo, state.activePage),
      ]);
      set({ pageData: page.page, editMode: false, editContent: '', pages: pd.pages||[], graphData: gd, graphRendered: false });
      toast('success','已保存');
    } catch(e) { toast('error','保存失败'); }
  },

  async createRepo(name, desc, template) {
    try {
      await api.createRepo(name, desc, template);
      const d = await api.repos();
      set({ repos: d.repos||[] });
      await actions.selectRepo(name);
      toast('success',`知识库 "${name}" 创建成功`);
      return true;
    } catch(e) { toast('error','创建失败：'+(e.message||e)); return false; }
  },

  async deleteRepo(name) {
    try {
      await api.deleteRepo(name);
      const d = await api.repos();
      const repos = d.repos || [];
      closeModal();
      if (repos.length > 0) {
        await actions.selectRepo(repos[0].name);
      } else {
        set({ repos, activeRepo:null, activeRepoId:null,
            pages:[], activePage:null, pageData:null, graphData:null, graphRendered:false,
            aiConfig:null, agentMessages:[], lintReport:null, lintHistory:[],
            lintRunning:false, lintPhase:null, lintLayer1:null, lintLayer2:null,
            materials:[], jobs:[],
            selectedMaterial:null, selectedProcessed:null,
            processedContent:null, processedEdited:false,
            routePlan:null, routeLoading:false, wbShowResult:false,
            logDrawerJobId:null, logDrawerLogs:[],
            jobMessages:{}, jobStartTimes:{}, matFilter:'all',
          });
      }
      set({ repos });
      toast('success', `知识库 "${name}" 已删除`);
    } catch(e) { toast('error','删除失败：'+(e.message||e)); }
  },

  async createPage(path, title) {
    if (!state.activeRepo) return false;
    if (!path.endsWith('.md')) path += '.md';
    try {
      await api.createPage(state.activeRepo, path, '', title);
      const d = await api.pages(state.activeRepo);
      set({ pages: d.pages||[] });
      await actions.loadPage(path);
      toast('success','页面已创建');
      return true;
    } catch(e) { toast('error','创建失败：'+(e.message||e)); return false; }
  },

  async deletePage(path) {
    if (!state.activeRepo) return;
    try {
      await api.deletePage(state.activeRepo, path);
      const [pd, gd] = await Promise.all([
        api.pages(state.activeRepo).catch(()=>({pages:[]})),
        api.graph(state.activeRepo).catch(()=>({nodes:[],edges:[]})),
      ]);
      set({ pages: pd.pages||[], activePage:null, pageData:null, graphData: gd, graphRendered: false });
      toast('success','已删除');
    } catch(e) { toast('error','删除失败'); }
  },

  async doSearch(q) {
    if (!state.activeRepo || !q) { set({ searchResults:null }); return; }
    try {
      const d = await api.search(state.activeRepo, q);
      set({ searchResults: d.results||[] });
    } catch(e) { set({ searchResults:[] }); }
  },

  setView(view) {
    if (!state.activeRepo) return;   // tabs disabled without a repo
    set({ activeView: view });
    if (view === 'graph' && state.activeRepo) {
      // Always refresh graph data when switching to graph tab
      set({ graphRendered: false });
      api.graph(state.activeRepo)
        .then(gd => {
          set({ graphData: gd });
          setTimeout(() => drawGraph(gd), 30);
        })
        .catch(() => {
          // Fallback to cached data if available
          if (state.graphData) setTimeout(() => drawGraph(state.graphData), 30);
        });
    }
    if (view === 'materials' && state.activeRepo) actions.loadMaterials();
  },

  async loadMaterials() {
    if (!state.activeRepo) return;
    const [md, jd] = await Promise.all([
      api.materials(state.activeRepo).catch(()=>({materials:[]})),
      api.jobs(state.activeRepo).catch(()=>({jobs:[]})),
    ]);
    const allJobs = jd.jobs || [];
    // Detect interrupted jobs from server (set by cancel+interrupt or cleanup_all_stale_jobs)
    const serverInterrupted = allJobs.filter(j => j.status === 'interrupted');
    const serverInterruptedIds = new Set(serverInterrupted.map(j => j.id));

    // Also merge localStorage snapshot (covers race: page closed before server processed cancel)
    let localInterrupted = [];
    try {
      const raw = localStorage.getItem(`prism_int_${state.activeRepo}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.ts && Date.now() - parsed.ts < 86_400_000) {   // within 24 h
          // Only include jobs not already accounted for by the server response
          localInterrupted = (parsed.jobs || [])
            .filter(j => !serverInterruptedIds.has(j.id))
            .map(j => ({ ...j, status: 'interrupted' }));
        }
      }
    } catch(_) {}

    const dismissed = _loadDismissedInterrupted();
    const allInterrupted = [...serverInterrupted, ...localInterrupted];

    // Deduplicate: same material + same type → keep the most recent one only.
    // Server jobs are listed first (more authoritative); local snapshot fills gaps.
    const _matKey = j => `${j.type||'compile'}::${j.params?.material || j.material || j.id}`;
    const _seen = new Map();
    for (const j of allInterrupted) {
      const key = _matKey(j);
      const existing = _seen.get(key);
      // Prefer server entries (have updated_at) over local snapshot; among same source pick latest
      const jTs = j.updated_at ? new Date(j.updated_at).getTime() : (j.ts || 0);
      const eTs = existing ? (existing.updated_at ? new Date(existing.updated_at).getTime() : (existing.ts || 0)) : -1;
      if (!existing || jTs >= eTs) _seen.set(key, j);
    }
    const newInterrupted = [..._seen.values()].filter(j => !dismissed.has(j.id));

    // Once we've surfaced the interrupted jobs, clear the localStorage snapshot
    if (serverInterrupted.length) {
      try { localStorage.removeItem(`prism_int_${state.activeRepo}`); } catch(_) {}
    }

    set({ materials: md.materials||[], jobs: allJobs, interruptedJobs: newInterrupted });
    if (newInterrupted.length) renderInterruptedBanner();
  },

  async uploadFile(file) {
    if (!state.activeRepo) { toast('error','请先选择知识库'); return; }
    const d = await api.upload(state.activeRepo, file);
    if (d.error) { toast('error','上传失败：'+d.error); return; }
    toast('success',`已上传：${d.file.name}`);
    await actions.loadMaterials();
  },

  // Batch upload with per-file progress bar
  async uploadFiles(files) {
    if (!state.activeRepo) { toast('error','请先选择知识库'); return; }
    const list = [...files].filter(f => f.size > 0);
    if (!list.length) return;

    // Show upload progress bar if uploading multiple or large files
    const totalSize = list.reduce((s, f) => s + f.size, 0);
    const showBar   = list.length > 1 || totalSize > 500_000;
    let progressBar = null;
    if (showBar) {
      progressBar = _showUploadProgress(0, list.length);
    }

    let ok = 0, fail = 0, loaded = 0;
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      try {
        const onProg = showBar ? (pct) => {
          _showUploadProgress((i + pct) / list.length, list.length, f.name);
        } : null;
        const d = await api.upload(state.activeRepo, f, onProg);
        if (d.error) { fail++; } else { ok++; }
      } catch { fail++; }
      if ((i + 1) % 5 === 0 || i === list.length - 1) {
        await actions.loadMaterials();
      }
    }
    _hideUploadProgress();
    if (fail === 0) toast('success', `已上传 ${ok} 个文件`);
    else toast('info', `上传完成：${ok} 成功，${fail} 失败`);
    await actions.loadMaterials();
  },

  async deleteMaterial(matPath, fileName) {
    if (!state.activeRepo) return;
    if (!confirm(`确定删除原始材料「${fileName}」？此操作不可恢复。`)) return;
    try {
      await api.deleteMaterial(state.activeRepo, matPath);
      toast('success', `已删除：${fileName}`);
      await actions.loadMaterials();
    } catch(e) { toast('error', '删除失败：' + (e.message || e)); }
  },

  async setTierOverride(matPath, tier) {
    // tier = "T1"|"T2"|"T3"|null (null clears override)
    if (!state.activeRepo) return;
    try {
      await fetch(`/wiki/api/repos/${encodeURIComponent(state.activeRepo)}/material-tier`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: matPath, tier: tier || '' }),
      });
      // Optimistically update state
      set({
        materials: (state.materials || []).map(m =>
          m.path === matPath
            ? { ...m, tier_override: tier || null, tier: tier || m.tier_auto || m.tier }
            : m
        )
      });
      renderMaterials();
      const label = tier ? `已设为 ${tier}（手动）` : '已恢复自动识别';
      toast('success', label);
    } catch(e) { toast('error', 'T级别设置失败：' + (e.message || e)); }
  },

  async compileFile(matPath) {
    if (!state.activeRepo) return;

    // Guard: if normalize was interrupted, prompt re-parse instead of letting
    // the backend reject with a generic "尚未标准化" error.
    const matBefore = (state.materials||[]).find(m => m.path === matPath);
    if (matBefore) {
      const ns = _effectiveNS(matBefore);
      if (ns === 'interrupted') {
        toast('warn', '上次解析被中断，请先重新解析再编译');
        set({ selectedMaterial: matPath, selectedProcessed: null });
        renderMaterialsView();
        return;
      }
      if (!['normalized','approved','review_needed'].includes(ns)) {
        toast('warn', `素材尚未标准化（当前：${ns}），请先解析后再编译`);
        set({ selectedMaterial: matPath, selectedProcessed: null });
        renderMaterialsView();
        return;
      }
    }

    const optimistic = (state.materials||[]).map(m =>
      m.path === matPath ? { ...m, compile_status: 'running', pages_count: 0 } : m
    );
    // Select this material in processed panel and show progress mode
    set({ materials: optimistic, selectedProcessed: matPath,
          selectedMaterial: null, logDrawerLogs: [], wbShowResult: false, routePlan: null });
    renderMaterialsView();
    toast('info', '正在提交编译任务…');
    try {
      const d = await api.compile(state.activeRepo, matPath);
      const starts = { ...state.jobStartTimes, [d.job_id]: Date.now() };
      set({ logDrawerJobId: d.job_id, jobStartTimes: starts });
      toast('success', '编译已启动');
      await actions.loadMaterials();
      actions._streamJob(d.job_id);
    } catch(e) {
      const msg = e.message || String(e);
      // Surface a friendlier hint when the backend rejects due to interrupted normalize
      if (msg.includes('interrupted') || msg.includes('标准化')) {
        toast('error', '编译被拒绝：素材解析状态异常，请先重新解析后再编译');
        set({ selectedMaterial: matPath, selectedProcessed: null });
      } else {
        toast('error', '启动失败：' + msg);
      }
      await actions.loadMaterials();
    }
  },

  async batchCompile() {
    if (!state.activeRepo) return;
    // If nothing selected, compile all pending/uncompiled files
    let paths = [...state.selectedMaterials];
    if (!paths.length) {
      paths = (state.materials||[])
        .filter(m => !m.compile_status || m.compile_status === 'uncompiled')
        .map(m => m.path);
    }
    if (!paths.length) { toast('info', '没有可编译的文件'); return; }

    // Optimistic update: immediately flip all selected files to "running"
    const optimistic = (state.materials||[]).map(m =>
      paths.includes(m.path)
        ? { ...m, compile_status: 'running', pages_count: 0 }
        : m
    );
    set({ materials: optimistic, selectedMaterials: new Set() });
    renderMaterialsView();
    toast('info', `正在提交 ${paths.length} 个文件的编译任务…`);

    try {
      const d = await api.compileBatch(state.activeRepo, paths);
      const now = Date.now();
      const starts = { ...state.jobStartTimes };
      d.job_ids.forEach(jid => { starts[jid] = now; });
      set({ logDrawerJobId: d.job_ids[0], logDrawerLogs: [], jobStartTimes: starts });
      toast('success', `编译队列已建立：${d.job_ids.length} 个任务`);
      await actions.loadMaterials();   // sync real job ids onto material rows
      d.job_ids.forEach(jid => actions._streamJob(jid));
    } catch(e) {
      toast('error', '批量编译启动失败：' + (e.message || e));
      await actions.loadMaterials();   // revert on error
    }
  },

  async batchDelete() {
    const paths = [...state.selectedMaterials];
    if (!paths.length || !state.activeRepo) return;
    if (!confirm(`确定删除选中的 ${paths.length} 个文件？此操作不可恢复。`)) return;
    let ok = 0;
    for (const p of paths) {
      try { await api.deleteMaterial(state.activeRepo, p); ok++; } catch {}
    }
    toast(ok === paths.length ? 'success' : 'error',
          `已删除 ${ok}/${paths.length} 个文件`);
    set({ selectedMaterials: new Set() });
    await actions.loadMaterials();
  },

  toggleSelectMaterial(path) {
    const sel = new Set(state.selectedMaterials);
    sel.has(path) ? sel.delete(path) : sel.add(path);
    set({ selectedMaterials: sel });
  },

  toggleSelectAll() {
    const all = (state.materials || []).map(m => m.path);
    const sel = state.selectedMaterials.size === all.length
      ? new Set()
      : new Set(all);
    set({ selectedMaterials: sel });
  },

  showLogDrawer(jobId) {
    if (!jobId) return;
    // Load persisted logs from jobs state for already-done jobs
    const job = (state.jobs || []).find(j => j.id === jobId);
    const logs = job?.logs || [];
    set({ logDrawerJobId: jobId, logDrawerLogs: logs });
    renderMaterials();
    // Re-stream if job is still running (SSE will replay from buffer)
    if (!job || job.status === 'running' || job.status === 'pending') {
      actions._streamJob(jobId);
    }
  },

  setMatFilter(f) {
    set({ matFilter: f });
  },

  // ── Two-phase actions ──────────────────────────────────────────

  // Legacy alias (kept for compatibility)
  async selectMaterial(matPath) {
    return actions.selectRawMaterial(matPath);
  },

  async selectRawMaterial(matPath) {
    const same = state.selectedMaterial === matPath;
    // If switching away from a different material, clear the normalize panel
    if (!same && state.normalizePanel?.matPath !== matPath) {
      _nbStopTimer();
      state.normalizePanel = null;
    }
    set({
      selectedMaterial:  same ? null : matPath,
      selectedProcessed: null,
      processedContent:  null,
      routePlan: null,
      processedEdited: false,
      wbShowResult: false,
    });
    renderMaterialsView();
  },

  async selectProcessedMaterial(matPath) {
    const same = state.selectedProcessed === matPath;
    set({
      selectedProcessed: same ? null : matPath,
      selectedMaterial:  null,
      processedContent:  null,
      routePlan: null,
      processedEdited: false,
      wbShowResult: false,
    });
    renderMaterialsView();
    if (!same) {
      const m = (state.materials || []).find(x => x.path === matPath);
      if (m?.processed_path) {
        try {
          const d = await api.getProcessed(state.activeRepo, m.processed_path);
          set({ processedContent: d.content });
          renderMaterialsView();
        } catch(_) {}
      }
    }
  },

  async normalizeMaterial(matPath) {
    if (!state.activeRepo) return;
    const optimistic = (state.materials||[]).map(m =>
      m.path === matPath ? {...m, normalize_status:'normalizing'} : m
    );
    // Immediately show the normalize panel in RUNNING state
    set({
      materials: optimistic,
      selectedMaterial: matPath,
      processedContent: null,
      routePlan: null,
      normalizePanel: { matPath, jobId: null, phase: 'starting',
                        tier: null, metaHint: null, total: 0,
                        pages: {}, logs: [], chars: 0, startTs: Date.now() },
    });
    renderMaterialsView();
    try {
      const d = await api.normalize(state.activeRepo, matPath);
      const starts = {...state.jobStartTimes, [d.job_id]: Date.now()};
      if (state.normalizePanel?.matPath === matPath) {
        state.normalizePanel.jobId   = d.job_id;
        state.normalizePanel.startTs = Date.now();
        _nbStartTimer();
      }
      set({ jobStartTimes: starts });
      await actions.loadMaterials();
      actions._streamJob(d.job_id, 'normalize', matPath);
    } catch(e) {
      toast('error', '标准化失败：' + (e.message||e));
      set({ normalizePanel: null });
      await actions.loadMaterials();
    }
  },

  async normalizeSelected() {
    if (!state.activeRepo) return;
    const paths = [...state.selectedMaterials].filter(p => {
      const m = (state.materials||[]).find(x=>x.path===p);
      return !m?.normalize_status || ['unprocessed','error','interrupted'].includes(m.normalize_status);
    });
    if (!paths.length) { toast('info','没有待标准化的文件'); return; }
    const optimistic = (state.materials||[]).map(m =>
      paths.includes(m.path) ? {...m, normalize_status:'normalizing'} : m
    );
    set({ materials: optimistic, selectedMaterials: new Set() });
    renderMaterialsView();
    toast('info', `正在提交 ${paths.length} 个文件的标准化…`);
    try {
      const d = await api.normalizeBatch(state.activeRepo, paths);
      const now = Date.now();
      const starts = {...state.jobStartTimes};
      d.job_ids.forEach(jid => { starts[jid] = now; });
      set({ jobStartTimes: starts });
      toast('success', `已提交 ${d.job_ids.length} 个标准化任务`);
      await actions.loadMaterials();
      d.job_ids.forEach((jid, i) => actions._streamJob(jid, 'normalize', paths[i]));
    } catch(e) {
      toast('error', '批量标准化失败：' + (e.message||e));
      await actions.loadMaterials();
    }
  },

  async saveProcessedEdit(matPath) {
    if (!state.activeRepo) return;
    const ta = document.getElementById('processed-editor-ta');
    if (!ta) return;
    const m = (state.materials||[]).find(x=>x.path===matPath);
    if (!m?.processed_path) return;
    try {
      await api.saveProcessed(state.activeRepo, m.processed_path, ta.value);
      set({ processedContent: ta.value, processedEdited: false });
      toast('success', '修改已保存');
    } catch(e) { toast('error', '保存失败'); }
  },

  async showRoutePreview(matPath) {
    if (!state.activeRepo) return;
    set({ routeLoading: true, routePlan: null });
    renderMaterialsView();
    try {
      const d = await api.routePreview(state.activeRepo, matPath);
      set({ routePlan: d.plan, routeLoading: false });
      renderMaterialsView();
    } catch(e) {
      set({ routeLoading: false });
      toast('error', '路由分析失败：' + (e.message||e));
      renderMaterialsView();
    }
  },

  async confirmCompile(matPath) {
    if (!state.activeRepo) return;
    set({ routePlan: null });
    // Reuse existing compileFile flow
    await actions.compileFile(matPath);
  },

  async approveAndCompile(matPath) {
    if (!state.activeRepo) return;
    try {
      await api.approveProcessed(state.activeRepo, matPath);
      const mats = (state.materials||[]).map(m =>
        m.path===matPath ? {...m, normalize_status:'approved'} : m
      );
      set({ materials: mats });
      toast('success', '已标记完成标注，开始编译…');
      await actions.compileFile(matPath);
    } catch(e) { toast('error', '操作失败：'+(e.message||e)); }
  },

  closeLogDrawer() {
    set({ logDrawerJobId: null, logDrawerLogs: [] });
    renderMaterials();
  },

  /**
   * SSE-based job monitor.
   * - Streams live events from /compile/<jobId>/stream
   * - Appends log lines directly to DOM for smooth real-time display
   * - Updates job progress bar in jobs panel
   * - Refreshes materials + pages on completion
   * - Heartbeat / TTFT events keep the UI alive during silent LLM waits
   * - Fake progress creep: bar crawls slowly toward next milestone when idle
   * - Synthesis chips: per-page status board rendered from synth_* events
   * - Auto-reconnects on network drop (up to 3 retries)
   * Falls back to polling if SSE is completely unavailable.
   */
  async _streamJob(jobId, jobType, matPath) {
    const repo = state.activeRepo;
    if (!repo || !jobId) return;
    // Prevent duplicate streams for the same job
    if (_activeStreams.has(jobId)) return;
    _activeStreams.add(jobId);

    // Init per-job event store and elapsed base
    if (!state.liveEvents) state.liveEvents = {};
    state.liveEvents[jobId] = [];
    const t0 = Date.now();

    // Stamp and store each incoming event
    const _storeEv = ev => { ev._ts = Date.now(); state.liveEvents[jobId].push(ev); };

    // Append rendered HTML into #wb-log-stream (DOM-direct, no full re-render)
    const _appendRow = html => {
      const stream = document.getElementById('wb-log-stream');
      if (!stream) return;
      // Remove "waiting" placeholder on first real row
      const first = stream.firstElementChild;
      if (first && first.querySelector && first.querySelector('[style*="opacity:0.4"]')) {
        stream.innerHTML = '';
      }
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      while (tmp.firstChild) stream.appendChild(tmp.firstChild);
      if (_wbAutoScroll) stream.scrollTop = stream.scrollHeight;
      else { const btn = qs('#wb-scroll-btn'); if (btn) btn.style.display = ''; }
    };

    // ── Fake progress creep ──────────────────────────────────────────
    // When no progress events arrive, slowly advance bar toward the next
    // milestone so it never appears frozen. Real events snap to truth.
    let _creepRaf = null;
    let _creepTarget = 0;
    let _creepCurrent = 0;
    const _startCreep = (currentPct, targetPct) => {
      _stopCreep();
      _creepCurrent = currentPct;
      _creepTarget  = targetPct;
      const _step = () => {
        if (_creepCurrent >= _creepTarget) return;
        _creepCurrent = Math.min(_creepTarget, _creepCurrent + 0.08);
        const fill = qs('#wb-bar-fill');
        if (fill) fill.style.width = _creepCurrent + '%';
        _creepRaf = requestAnimationFrame(_step);
      };
      _creepRaf = requestAnimationFrame(_step);
    };
    const _stopCreep = () => { if (_creepRaf) { cancelAnimationFrame(_creepRaf); _creepRaf = null; } };

    // ── Synthesis chips state ────────────────────────────────────────
    const _synthState = {};   // path → 'pending'|'running'|'done'|'error'
    let _synthTotal = 0;
    let _synthDone  = 0;
    let _synthStart = 0;      // timestamp when first synth_page_start received

    const _initSynthPanel = (pages) => {
      _synthTotal = pages.length;
      _synthDone  = 0;
      _synthStart = 0;
      pages.forEach(p => { _synthState[p.path] = 'pending'; });
      const panel = qs('#wb-synth-panel');
      if (!panel) return;
      panel.style.display = '';
      const grid = qs('#wb-synth-grid');
      if (!grid) return;
      grid.innerHTML = pages.map(p => {
        const label = p.path.split('/').pop();
        return `<div class="synth-chip synth-pending" id="sc_${CSS.escape(p.path)}" title="${esc(p.path)}">${esc(label)}</div>`;
      }).join('');
      _updateSynthHeader();
    };

    const _updateSynthHeader = () => {
      const hdr = qs('#wb-synth-hdr');
      if (!hdr) return;
      const done = _synthDone, total = _synthTotal;
      if (!total) return;
      let eta = '';
      if (_synthStart && done > 0) {
        const avgMs = (Date.now() - _synthStart) / done;
        const remMs = avgMs * (total - done);
        const remS  = Math.round(remMs / 1000);
        eta = remS > 5 ? ` · 预计剩余 ${remS > 60 ? Math.round(remS/60)+'m' : remS+'s'}` : '';
      }
      hdr.textContent = `知识合成 · ${done} / ${total} 页完成${eta}`;
    };

    const _setSynthChip = (path, status, chars) => {
      _synthState[path] = status;
      const chip = document.getElementById('sc_' + CSS.escape(path));
      if (!chip) return;
      chip.className = `synth-chip synth-${status}`;
      const label = path.split('/').pop();
      const suffix = status === 'done' ? ` <span class="sc-chars">${chars ? _fmtChars(chars) : ''}</span>`
                   : status === 'running' ? ' <span class="sc-spin">⟳</span>'
                   : status === 'error'   ? ' ✗' : '';
      chip.innerHTML = esc(label) + suffix;
    };

    // ── Alive indicator ──────────────────────────────────────────────
    // Updated on heartbeat; frontend shows elapsed time + pulse dot.
    const _updateAlive = (elapsedS) => {
      const el = qs('#wb-alive');
      if (!el) return;
      el.style.display = '';
      const m = Math.floor(elapsedS / 60), s = elapsedS % 60;
      el.textContent = `${m ? m+'m ' : ''}${s}s`;
    };
    const _showWaiting = (stage) => {
      const el = qs('#wb-waiting-label');
      if (!el) return;
      el.style.display = '';
      el.textContent = `等待模型响应… (${stage || 'LLM'})`;
    };
    const _hideWaiting = () => {
      const el = qs('#wb-waiting-label');
      if (el) el.style.display = 'none';
    };

    // Currently-active LLM output element (receives token deltas)
    let _llmOutEl = null;

    // ── SSE read loop with auto-reconnect ────────────────────────────
    const url = api.compileStreamUrl(repo, jobId);
    let _retries = 0;
    const MAX_RETRIES = 3;

    const _readStream = async () => {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('stream unavailable');
      const reader = resp.body.getReader();
      const dec    = new TextDecoder();
      let buf      = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6).trim();
          if (!raw) continue;
          try {
            const ev = JSON.parse(raw);
            _storeEv(ev);
            const ts = `+${((ev._ts - t0)/1000).toFixed(1)}s`;

            // ── normalize: classify ────────────────────────────
            if (ev.type === 'classify' && jobType === 'normalize') {
              if (state.normalizePanel?.matPath === matPath) {
                Object.assign(state.normalizePanel, {
                  tier: ev.tier, metaHint: ev.meta_hint,
                  total: ev.total, phase: 'running',
                  directPages: ev.direct_pages, llmPages: ev.llm_pages, imagPages: ev.image_pages,
                });
                _nbUpdateHeader(ev);
                if (ev.total > 1) _nbInitPageGrid(ev.total);
              }
            }

            // ── normalize: page_start ─────────────────────────
            if (ev.type === 'page_start' && jobType === 'normalize') {
              if (state.normalizePanel?.matPath === matPath) {
                state.normalizePanel.pages[ev.page] = { mode: ev.mode, status: 'running' };
                _nbSetPageChip(ev.page, 'running', ev.mode);
              }
            }

            // ── normalize: page_done ──────────────────────────
            if (ev.type === 'page_done' && jobType === 'normalize') {
              if (state.normalizePanel?.matPath === matPath) {
                const st = ev.mode === 'error' ? 'error' : 'done';
                state.normalizePanel.pages[ev.page] = { mode: ev.mode, status: st };
                state.normalizePanel.chars += (ev.chars || 0);
                _nbSetPageChip(ev.page, st, ev.mode);
                const done = Object.values(state.normalizePanel.pages).filter(p=>p.status==='done'||p.status==='error').length;
                _nbUpdateProgress(done, state.normalizePanel.total || 1);
              }
              // append log row for page_done
              const modeLabel = ev.mode === 'image' ? 'OCR' : ev.mode === 'text_llm' ? 'LLM格式化' : '直提';
              const nbLog = qs('#nb-log-stream');
              if (nbLog) {
                const cls = ev.mode === 'error' ? 'error' : ev.mode === 'image' ? 'accent' : '';
                const ic  = ev.mode === 'error' ? '✗' : '✓';
                const row = document.createElement('div');
                row.className = `wl-row ${cls}`;
                row.innerHTML = `<span class="wl-ts">${ts}</span><span class="wl-icon">${ic}</span><span class="wl-text">第 ${ev.page} 页 · ${modeLabel}${ev.chars?' · '+ev.chars+'字符':''}</span>`;
                nbLog.appendChild(row);
                if (_wbAutoScroll) nbLog.scrollTop = nbLog.scrollHeight;
              }
            }

            // ── log ──────────────────────────────────────────────
            if (ev.type === 'log') {
              _llmOutEl = null;
              if (!state.logDrawerLogs) state.logDrawerLogs = [];
              state.logDrawerLogs.push(ev.message);
              state.jobMessages = { ...state.jobMessages, [jobId]: ev.message };
              const msg = ev.message || '';
              const cls = msg.includes('✅')||msg.includes('✓') ? 'success'
                        : msg.includes('❌')||msg.includes('失败') ? 'error'
                        : (msg.includes('路由')||msg.includes('合成')||msg.includes('LLM')) ? 'accent' : '';
              const ic  = cls==='success' ? '✓' : cls==='error' ? '✗' : '·';
              // For normalize jobs, append to nb-log-stream; for compile append to wb-log-stream
              if (jobType === 'normalize') {
                const nbLog = qs('#nb-log-stream');
                if (nbLog) {
                  const row = document.createElement('div');
                  row.className = `wl-row ${cls}`;
                  row.innerHTML = `<span class="wl-ts">${ts}</span><span class="wl-icon">${ic}</span><span class="wl-text">${esc(msg)}</span>`;
                  nbLog.appendChild(row);
                  if (_wbAutoScroll) nbLog.scrollTop = nbLog.scrollHeight;
                }
              } else {
              _appendRow(`<div class="wl-row ${cls}">
                <span class="wl-ts">${ts}</span>
                <span class="wl-icon">${ic}</span>
                <span class="wl-text">${esc(msg)}</span>
              </div>`);
              if (state.logDrawerJobId === jobId) {
                const db = document.getElementById('log-drawer-body');
                if (db) { const d=document.createElement('div'); d.className='log-line '+_logClass(msg); d.textContent=msg; db.appendChild(d); db.scrollTop=db.scrollHeight; }
              }
              const msgEl = document.querySelector(`[data-job-msg="${jobId}"]`);
              if (msgEl) msgEl.textContent = _stripTimestamp(ev.message);
              } // end else (compile log)
            }

            // ── llm_prompt ───────────────────────────────────────
            if (ev.type === 'llm_prompt') {
              _llmOutEl = null;
              const label = _stageLabel(ev.stage);
              const sid = (jobId + ev.stage).replace(/[^a-z0-9]/gi,'_');
              _appendRow(`<div class="wl-llm-block expanded" id="llmb_${sid}">
                <div class="wl-llm-header" onclick="this.parentElement.classList.toggle('expanded')">
                  <span class="wl-llm-chevron">▶</span>
                  <span>→ LLM · ${esc(label)}</span>
                  <span style="opacity:0.5;margin-left:auto;font-size:10px">${ev.chars||0} 字符 prompt</span>
                  <span style="opacity:0.5;font-size:10px;margin-left:8px">${ts}</span>
                </div>
                <div class="wl-llm-output wl-llm-cursor" id="llmo_${sid}"></div>
              </div>`);
              _llmOutEl = document.getElementById(`llmo_${sid}`);
            }

            // ── heartbeat — SSE alive signal ─────────────────────
            if (ev.type === 'heartbeat') {
              _updateAlive(ev.elapsed_s || 0);
              continue;
            }

            // ── llm_waiting — TTFT not yet received ──────────────
            if (ev.type === 'llm_waiting') {
              _showWaiting(ev.stage || '');
              continue;
            }

            // ── synth_init — synthesis chips board ────────────────
            if (ev.type === 'synth_init' && ev.pages) {
              _initSynthPanel(ev.pages);
              _startCreep(45, 78);
              continue;
            }

            // ── synth_page_start ──────────────────────────────────
            if (ev.type === 'synth_page_start') {
              if (!_synthStart) _synthStart = Date.now();
              _setSynthChip(ev.path, 'running', 0);
              _updateSynthHeader();
              continue;
            }

            // ── synth_page_done ───────────────────────────────────
            if (ev.type === 'synth_page_done') {
              _synthDone++;
              _setSynthChip(ev.path, ev.ok ? 'done' : 'error', ev.chars || 0);
              _updateSynthHeader();
              continue;
            }

            // ── llm_token ────────────────────────────────────────
            if (ev.type === 'llm_token' && _llmOutEl) {
              _hideWaiting();
              _llmOutEl.textContent += ev.delta || '';
              if (_wbAutoScroll) { const s=qs('#wb-log-stream'); if(s) s.scrollTop=s.scrollHeight; }
            }

            // ── llm_done ─────────────────────────────────────────
            if (ev.type === 'llm_done') {
              _hideWaiting();
              if (_llmOutEl) { _llmOutEl.classList.remove('wl-llm-cursor'); _llmOutEl=null; }
              const label = _stageLabel(ev.stage);
              _appendRow(`<div class="wl-row accent">
                <span class="wl-ts">${ts}</span>
                <span class="wl-icon">←</span>
                <span class="wl-text">LLM · ${esc(label)} 完成${ev.error?' ❌ '+esc(ev.error):' · '+(ev.chars||0)+' 字符'}</span>
              </div>`);
            }

            // ── progress ─────────────────────────────────────────
            if (ev.type === 'progress') {
              _stopCreep();
              const pct = Math.round((ev.value||0)*100);
              state.jobs = (state.jobs||[]).map(j=>j.id===jobId?{...j,progress:ev.value,status:'running'}:j);
              state.jobMessages = {...state.jobMessages,[jobId]:ev.message||''};
              if (jobType === 'normalize' && state.normalizePanel?.matPath === matPath) {
                const msgEl = qs('#nb-status-msg');
                if (msgEl && ev.message) msgEl.textContent = ev.message;
                const nbFill = qs('#nb-fill');
                if (nbFill && state.normalizePanel.total <= 1) nbFill.style.width = pct + '%';
                const nbPct = qs('#nb-pct');
                if (nbPct && state.normalizePanel.total <= 1) nbPct.textContent = pct + '%';
              }
              const fill=qs('#wb-bar-fill'); if(fill) fill.style.width=pct+'%';
              const pctEl=qs('#wb-bar-pct'); if(pctEl) pctEl.textContent=pct+'%';
              const ai=_phaseIdxFromProgress(ev.value);
              document.querySelectorAll('.wb-stage-pill').forEach((pill,i)=>{
                pill.className='wb-stage-pill'+(i<ai?' done':i===ai?' active':'');
                const dot=pill.querySelector('.wb-stage-dot');
                if(dot){dot.className='wb-stage-dot'+(i<ai?' done':i===ai?' active':'');dot.textContent=i<ai?'✓':'';}
              });
              const bar=document.querySelector(`[data-job-bar="${jobId}"]`); if(bar) bar.style.width=pct+'%';
              // Trigger slow creep toward next milestone when inside synthesis
              const nextMile = pct < 45 ? 45 : pct < 80 ? 80 : pct < 92 ? 92 : 99;
              if (nextMile > pct) _startCreep(pct, nextMile);
            }

            // ── status ───────────────────────────────────────────
            if (ev.type === 'status') {
              _stopCreep();
              _hideWaiting();
              state.jobs=(state.jobs||[]).map(j=>j.id===jobId?{...j,status:ev.status}:j);
              const selMat=state.selectedProcessed||state.selectedMaterial;
              const selM=(state.materials||[]).find(m=>m.compile_job_id===jobId||m.path===selMat);
              if(selM){ if(ev.status==='done') set({wbShowResult:true}); renderWorkbench(); }
              renderPipelineProcessed(); renderPipelineRaw();
            }

            if (ev.type === 'done') return true; // signal clean finish

          } catch(_) {}
        }
      }
      return false;
    };

    // ── Execute with auto-reconnect ──────────────────────────────────
    let _streamFinished = false;
    try {
      while (!_streamFinished && _retries <= MAX_RETRIES) {
        try {
          _streamFinished = await _readStream();
          break;
        } catch(netErr) {
          _retries++;
          if (_retries > MAX_RETRIES) break;
          // Brief pause then reconnect — subscribe_live replays persisted logs
          await new Promise(r => setTimeout(r, 1500 * _retries));
          _appendRow(`<div class="wl-row" style="opacity:0.5;font-size:10px">
            <span class="wl-ts">~</span>
            <span class="wl-text">重新连接… (${_retries}/${MAX_RETRIES})</span>
          </div>`);
        }
      }
    } catch(_) {
      // Unexpected error — fall through to polling fallback below
    } finally {
      _stopCreep();
    }

    // If all retries exhausted without a clean "done" event, enter polling fallback.
    // This covers the server-restart scenario: the server may be back up and will
    // already have marked the job as 'error' (via cleanup_all_stale_jobs on startup).
    if (!_streamFinished) {
      _appendRow(`<div class="wl-row" style="opacity:0.5;font-size:10px">
        <span class="wl-ts">~</span>
        <span class="wl-text">SSE 连接已断开，切换为轮询模式…</span>
      </div>`);
      // _pollJobFallback owns the _activeStreams slot from here
      actions._pollJobFallback(jobId);
      return;
    }

    // Final state refresh after job ends
    const jd = await api.jobs(repo).catch(() => null);
    if (jd) { set({ jobs: jd.jobs || [] }); renderCompileMonitor(); }
    const md = await api.materials(repo).catch(() => null);
    if (md) { set({ materials: md.materials || [] }); renderMaterials(); }
    const job = (jd?.jobs || []).find(j => j.id === jobId);
    if (job?.status === 'done') {
      const pd = await api.pages(repo).catch(() => null);
      if (pd) { set({ pages: pd.pages || [] }); renderSidebar(); }
      if (jobType !== 'normalize') toast('success', job.message || '编译完成');
    } else if (job?.status === 'cancelled') {
      toast('info', '任务已取消，素材状态已回滚，可重新开始');
    } else if (job?.status === 'interrupted') {
      toast('info', '任务已中断，可在上方「中断记录」中选择重新运行');
    } else if (job?.status === 'error') {
      toast('error', job.message || (jobType === 'normalize' ? '标准化失败' : '编译失败'));
    }

    // Release active stream slot so the workbench can reconnect if needed
    _activeStreams.delete(jobId);

    // For normalize jobs: auto-select the processed result when done
    if (jobType === 'normalize' && matPath === state.selectedMaterial && job?.status === 'done') {
      _nbStopTimer();
      const mats = (await api.materials(repo).catch(()=>null))?.materials || state.materials;
      set({ materials: mats });
      const m = mats.find(x => x.path === matPath);
      // Load processed content then switch selection to the processed file
      let content = null;
      if (m?.processed_path) {
        try { content = (await api.getProcessed(repo, m.processed_path)).content; } catch(_) {}
      }
      set({
        selectedMaterial:  null,
        selectedProcessed: matPath,
        processedContent:  content,
        processedEdited:   false,
        routePlan:         null,
        wbShowResult:      false,
        normalizePanel:    null,
      });
      renderMaterialsView();
    }
    // Refresh interrupted banner in case the job just ended as interrupted
    if (job?.status === 'interrupted') {
      await actions.loadMaterials();
      renderInterruptedBanner();
    }
  },

  // Cancel a running job
  async cancelJob(jobId) {
    const repo = state.activeRepo;
    if (!repo || !jobId) return;
    try {
      const result = await api.cancelJob(repo, jobId);
      if (result?.status === 'cancelled') {
        // Backend cancelled immediately (no live thread — server was restarted)
        state.jobs = (state.jobs || []).map(j =>
          j.id === jobId ? { ...j, status: 'cancelled', message: '任务已强制取消（服务重启后残留）' } : j
        );
        renderCompileMonitor();
        toast('info', '残留任务已清除');
      } else {
        // Cooperative cancel — worker will stop at next checkpoint
        state.jobs = (state.jobs || []).map(j =>
          j.id === jobId ? { ...j, status: 'cancelling', message: '取消中…' } : j
        );
        renderCompileMonitor();
        toast('info', '已发送取消请求，任务将在当前步骤完成后停止');
      }
    } catch(e) {
      toast('error', '取消失败：' + (e.message || e));
    }
  },

  // Dismiss a finished/cancelled/error job card from the UI (frontend-only, no server call)
  dismissJob(jobId) {
    state.jobs = (state.jobs || []).filter(j => j.id !== jobId);
    renderCompileMonitor();
  },

  // Dismiss an interrupted job card (persists to localStorage so it won't reappear)
  dismissInterruptedJob(jobId) {
    const dismissed = _loadDismissedInterrupted();
    dismissed.add(jobId);
    _saveDismissedInterrupted(dismissed);
    state.interruptedJobs = (state.interruptedJobs || []).filter(j => j.id !== jobId);
    renderInterruptedBanner();
    renderCompileMonitor();
  },

  // Re-run an interrupted job (normalize or compile)
  async rerunInterruptedJob(jobId) {
    const job = (state.interruptedJobs || []).find(j => j.id === jobId);
    if (!job) return;
    // localStorage snapshot stores 'material' directly; server jobs use 'params.material'
    const matPath = job.params?.material || job.material;
    if (!matPath) return;
    const isNormalize = job.type === 'normalize';
    const repo = state.activeRepo;

    // Cancel any still-running jobs for the same material.
    // Covers the race where the LLM was mid-flight when the page was closed.
    const stillRunning = (state.jobs || []).filter(j =>
      ['running', 'pending'].includes(j.status) &&
      (j.params?.material === matPath || j.material === matPath)
    );
    if (stillRunning.length) {
      await Promise.all(stillRunning.map(j =>
        fetch(`/wiki/api/repos/${encodeURIComponent(repo)}/compile/${j.id}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ interrupt: true }),
        }).catch(() => {})
      ));

      // Poll until the backend confirms all jobs are terminal (max 20s).
      // Necessary because LLM calls can take several seconds to unwind.
      const cancelledIds = new Set(stillRunning.map(j => j.id));
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 800));
        const jd = await api.jobs(repo).catch(() => null);
        if (!jd) break;
        const live = (jd.jobs || []).filter(j =>
          cancelledIds.has(j.id) && ['running', 'pending'].includes(j.status)
        );
        set({ jobs: jd.jobs || [] });
        if (!live.length) break;   // all confirmed terminal
      }
    }

    // Dismiss the interrupted card
    actions.dismissInterruptedJob(jobId);

    // Refresh materials so we start from a clean state
    await actions.loadMaterials();

    // Restart the appropriate operation
    if (isNormalize) {
      await actions.normalizeMaterial(matPath);
    } else {
      const m = (state.materials || []).find(x => x.path === matPath);
      if (m) {
        set({ selectedProcessed: matPath, selectedMaterial: null, wbShowResult: false });
        renderMaterialsView();
        await actions.compileFile(matPath);
      }
    }
  },

  // Lightweight polling fallback when SSE stream is unavailable
  async _pollJobFallback(jobId) {
    const repo = state.activeRepo;
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const jd = await api.jobs(repo).catch(() => null);
      if (!jd) break;
      const jobs = jd.jobs || [];
      const job  = jobs.find(j => j.id === jobId);
      set({ jobs });
      if (state.logDrawerJobId === jobId) {
        set({ logDrawerLogs: job?.logs || [] });
        renderMaterials();
      }
      if (job && ['done', 'error', 'cancelled', 'interrupted'].includes(job.status)) {
        _activeStreams.delete(jobId);
        const md = await api.materials(repo).catch(() => null);
        if (md) { set({ materials: md.materials || [] }); renderMaterials(); }
        if (job.status === 'done') {
          const pd = await api.pages(repo).catch(() => null);
          if (pd) { set({ pages: pd.pages || [] }); renderSidebar(); }
          toast('success', job.message);
        } else if (job.status === 'cancelled') {
          toast('info', '任务已取消');
        } else if (job.status === 'interrupted') {
          await actions.loadMaterials();
          renderInterruptedBanner();
        } else {
          toast('error', job.message);
        }
        break;
      }
    }
    _activeStreams.delete(jobId);
    // If job is still running/pending after 180 s of polling, SSE is permanently unavailable.
    const stuckJob = (state.jobs || []).find(j => j.id === jobId);
    if (stuckJob && (stuckJob.status === 'running' || stuckJob.status === 'pending')) {
      toast('error', '任务长时间无响应，可能是服务重启导致。请点击 × 取消后重新编译，或重启服务后刷新页面。');
      renderCompileMonitor();
    }
  },

  // ── v2: Prism Agent ──────────────────────────────────────────────

  async loadAIConfig() {
    if (!state.activeRepo) return;
    try {
      const d = await api.aiConfig.get(state.activeRepo);
      set({ aiConfig: d.config || {} });
    } catch(e) { set({ aiConfig: {} }); }
  },

  async saveAIConfig(config) {
    if (!state.activeRepo) return;
    try {
      const d = await api.aiConfig.update(state.activeRepo, config);
      set({ aiConfig: d.config });
      toast('success', 'AI 配置已保存');
      closeModal();
    } catch(e) { toast('error', '保存失败'); }
  },

  async loadCachedLint() {
    if (!state.activeRepo) return;
    try {
      const d = await api.agent.lintCached(state.activeRepo);
      if (d.report) {
        set({ lintReport: d.report, lintHistory: d.history || [] });
        _refreshLintBadge();
      }
    } catch {}
  },

  async runLint() {
    if (!state.activeRepo) return;
    const btn = qs('#btn-agent-lint');
    if (btn) btn.classList.add('lint-running');

    // Show panel immediately in loading state
    set({ lintReport: null, lintRunning: true, lintPhase: 'start', lintLayer1: null, lintLayer2: null });
    renderLintPanel();

    try {
      const resp = await api.agent.lint(state.activeRepo);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

      const reader = resp.body.getReader();
      const dec    = new TextDecoder();
      let buf      = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim());
            if (ev.phase === 'start') {
              set({ lintPhase: 'layer1', lintRunning: true });
              renderLintPanel();
            } else if (ev.phase === 'layer1_done') {
              set({ lintLayer1: ev.issues, lintPhase: 'layer2' });
              renderLintPanel();
            } else if (ev.phase === 'layer2_done') {
              set({ lintLayer2: ev.issues, lintPhase: 'computing' });
              renderLintPanel();
            } else if (ev.phase === 'done') {
              const r    = ev.report;
              const hist = state.lintHistory || [];
              set({ lintReport: r, lintRunning: false, lintPhase: 'done',
                    lintHistory: [...hist, { score: r.health_score, at: r.generated_at }].slice(-30) });
              _refreshLintBadge();
              renderLintPanel();
              const s = r.scores?.overall ?? r.health_score;
              const emoji = s >= 80 ? '🟢' : s >= 50 ? '🟡' : '🔴';
              toast('success', `质检完成 ${emoji} 健康度 ${s}%`);
            } else if (ev.phase === 'error') {
              set({ lintRunning: false, lintPhase: 'error' });
              renderLintPanel();
              toast('error', '质检出错：' + ev.message);
            }
          } catch {}
        }
      }
    } catch(e) {
      set({ lintRunning: false, lintPhase: 'error' });
      renderLintPanel();
      toast('error', '质检失败：' + e.message);
    } finally {
      if (btn) btn.classList.remove('lint-running');
      set({ lintRunning: false });
    }
  },

  async lintAddToIndex(pagePath) {
    if (!state.activeRepo) return;
    try {
      await api.agent.lintAddIndex(state.activeRepo, pagePath);
      toast('success', '已加入索引');
      // Mark as fixed in local state
      const r = state.lintReport;
      if (r) {
        r.orphans = (r.orphans||[]).filter(p => p.path !== pagePath);
        set({ lintReport: {...r} }); renderLintPanel();
      }
    } catch(e) { toast('error', '操作失败：' + e.message); }
  },

  async lintExpandPage(pagePath) {
    if (!state.activeRepo) return;
    try {
      const d = await api.agent.lintExpand(state.activeRepo, pagePath);
      if (d.job_id) {
        toast('success', '已触发 AI 扩写，编译中…');
        const r = state.lintReport;
        if (r) {
          r.thin_pages = (r.thin_pages||[]).filter(p => p.path !== pagePath);
          set({ lintReport: {...r} }); renderLintPanel();
        }
        const idx = state.agentMessages.length;
        const msgs = [...state.agentMessages, { role:'compile_job', content:'', jobId: d.job_id, label:`扩写 ${pagePath.split('/').pop()}` }];
        set({ agentMessages: msgs, activeView: 'agent' });
        renderViews();
        _streamCompileJob(d.job_id, idx);
      }
    } catch(e) { toast('error', '扩写触发失败：' + e.message); }
  },

  async lintCreatePage(title) {
    if (!state.activeRepo) return;
    try {
      const d = await api.agent.lintCreate(state.activeRepo, title);
      toast('success', `页面已创建：${d.page_path}`);
      const r = state.lintReport;
      if (r) {
        r.gaps = (r.gaps||[]).filter(g => g.title !== title && g.id !== title);
        set({ lintReport: {...r} }); renderLintPanel();
      }
      await actions.loadPages();
    } catch(e) { toast('error', '创建失败：' + e.message); }
  },

  async lintNormalizeLinks() {
    if (!state.activeRepo) return;
    if (!confirm('链接规范化将把全库中使用标题（含版本号）引用的 [[wiki链接]] 统一改写为文件名引用。\n这是一次性的全量修复，修复后知识图谱将重建。\n\n确认继续？')) return;
    try {
      toast('info', '链接规范化进行中…');
      const d = await api.agent.lintNormalizeLinks(state.activeRepo);
      toast('success', `完成：扫描 ${d.pages_scanned} 页，改写 ${d.pages_rewritten} 页，修复 ${d.links_fixed} 个链接`);
      // Reload graph and lint report
      await actions.loadGraph();
      set({ lintReport: null }); renderLintPanel();
    } catch(e) { toast('error', '规范化失败：' + e.message); }
  },

  async lintIgnoreConcept(concept) {
    if (!state.activeRepo) return;
    try {
      await api.agent.lintIgnore(state.activeRepo, concept);
      toast('info', `「${concept}」已加入忽略列表，下次质检不再提示`);
      // Remove from local report immediately
      const r = state.lintReport;
      if (r) {
        r.gaps = (r.gaps || []).filter(g => g.title !== concept && g.id !== concept);
        set({ lintReport: {...r} }); renderLintPanel();
      }
    } catch(e) { toast('error', '操作失败：' + e.message); }
  },

  async lintBulkFix(types) {
    if (!state.activeRepo) return;
    const label = types.includes('orphans') && types.includes('gaps')
      ? '孤立页面 + 概念缺口' : types.includes('orphans') ? '孤立页面' : '概念缺口';
    if (!confirm(`一键修复将自动处理：${label}。\n孤立页面会加入索引，概念缺口会生成骨架页。\n\n确认继续？`)) return;
    try {
      const d = await api.agent.lintBulkFix(state.activeRepo, types);
      toast('success', `修复完成：${d.fixed} 项处理，${d.skipped} 项跳过`);
      // Remove fixed items from local report
      const r = state.lintReport;
      if (r) {
        if (types.includes('orphans')) r.orphans = [];
        if (types.includes('gaps'))    r.gaps    = [];
        set({ lintReport: {...r} }); renderLintPanel();
      }
    } catch(e) { toast('error', '一键修复失败：' + e.message); }
  },

  async runLintDeep() {
    if (!state.activeRepo) return;
    set({ lintDeepRunning: true, lintDeepFindings: [] });
    renderLintPanel();
    try {
      const resp = await api.agent.lintDeep(state.activeRepo);
      if (!resp.ok) { set({ lintDeepRunning: false }); renderLintPanel(); return; }
      const reader = resp.body.getReader();
      const dec    = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop();
        for (const chunk of parts) {
          const line = chunk.trim();
          if (!line.startsWith('data:')) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim());
            const fs = state.lintDeepFindings || [];
            if (ev.phase === 'finding') {
              set({ lintDeepFindings: [...fs, ev.finding] });
              renderLintPanel();
            } else if (ev.phase === 'done') {
              set({ lintDeepRunning: false, lintDeepSummary: ev.summary });
              renderLintPanel();
            } else if (ev.phase === 'error') {
              set({ lintDeepRunning: false });
              toast('error', ev.message);
              renderLintPanel();
            }
          } catch(_) {}
        }
      }
    } catch(e) {
      set({ lintDeepRunning: false });
      toast('error', '深度分析失败：' + e.message);
      renderLintPanel();
    }
  },

  async sendAgentMessage(instruction, mentionedPages) {
    if (!state.activeRepo || !instruction.trim() || state.agentStreaming) return;
    const history = state.agentMessages.map(m => ({ role: m.role, content: m.content }));
    const msgs = [...state.agentMessages,
      { role: 'user',  content: instruction },
      { role: 'agent', content: '', streaming: true, thinking: true, sources: [] },
    ];
    set({ agentMessages: msgs, agentStreaming: true });
    renderAgentMessages();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);

    try {
      const resp = await api.agent.chat(state.activeRepo, instruction, history, controller.signal, mentionedPages || []);
      if (!resp.ok) {
        const txt = await resp.text().catch(() => resp.status);
        throw new Error(`服务器错误 ${resp.status}：${txt}`);
      }

      const reader = resp.body.getReader();
      const dec    = new TextDecoder();
      let buf      = '';

      outer: while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6).trim();
          if (!raw) continue;
          try {
            const ev = JSON.parse(raw);
            if (ev.done) break outer;
            if (ev.heartbeat) continue;

            const last = state.agentMessages[state.agentMessages.length - 1];

            // Thinking indicator — already shown, nothing to update
            if (ev.type === 'thinking') continue;

            // Sources arrive just before LLM starts streaming
            if (ev.type === 'sources' && Array.isArray(ev.pages)) {
              last.sources  = ev.pages;
              last.thinking = false;
              renderAgentMessages();
              continue;
            }

            // Text chunk
            if (ev.content) {
              last.thinking  = false;
              last.content  += ev.content;
              renderAgentMessages();
            }

            // correction / qa_save compile job notifications
            if (ev.action === 'correction_submitted' || ev.action === 'qa_compile_submitted') {
              toast('info', `知识正在编译整合中，任务 #${ev.job_id}`);
            }
            if (ev.action === 'qa_saved') {
              toast('success', `已存入 Wiki：${ev.page_path}`);
            }

            // Side-effects
            if (ev.action === 'lint' && ev.result) {
              set({ lintReport: ev.result }); renderLintPanel(); _refreshLintBadge();
            }
          } catch(_) {}
        }
      }
    } catch(e) {
      const isAbort = e.name === 'AbortError';
      state.agentMessages[state.agentMessages.length-1].content =
        isAbort ? '请求超时，请重试。' : '请求失败：' + e.message;
    } finally {
      clearTimeout(timeout);
    }
    const last = state.agentMessages[state.agentMessages.length - 1];
    last.streaming = false;
    last.thinking  = false;
    set({ agentStreaming: false });
    _saveAgentHistory(state.activeRepoId, state.agentMessages);
    renderAgentMessages();
  },

  saveQAToWiki(msgIndex) {
    const msgs = state.agentMessages || [];
    const m = msgs[msgIndex];
    if (!m || m.wikiSaved || m.wikiSaving) return;
    msgs[msgIndex] = { ...m, showWikiForm: !m.showWikiForm };
    set({ agentMessages: msgs });
    renderAgentMessages();
    setTimeout(() => { qs(`#wiki-title-${msgIndex}`)?.focus(); }, 40);
  },

  async saveQAToWikiConfirm(msgIndex) {
    const msgs = state.agentMessages || [];
    const m = msgs[msgIndex];
    if (!m || m.wikiSaving) return;
    const title = (qs(`#wiki-title-${msgIndex}`)?.value || '').trim() || 'Agent 笔记';
    msgs[msgIndex] = { ...m, wikiSaving: true, showWikiForm: false };
    set({ agentMessages: msgs });
    renderAgentMessages();
    try {
      const d = await api.agent.saveQA(state.activeRepo, m.content || '', title, m.sources || []);
      if (d.job_id) {
        const cjIdx = msgs.length;
        msgs.push({ role: 'compile_job', jobId: d.job_id, label: title, source: 'wiki_save',
                    status: 'running', synthChips: {}, logLines: [], startedAt: Date.now() });
        msgs[msgIndex] = { ...msgs[msgIndex], wikiSaving: false, wikiSaved: true };
        set({ agentMessages: msgs });
        renderAgentMessages();
        _streamCompileJob(d.job_id, cjIdx);
      } else {
        msgs[msgIndex] = { ...msgs[msgIndex], wikiSaving: false, wikiSaved: true };
        set({ agentMessages: msgs });
        renderAgentMessages();
        showToast('已存入 Wiki', 'success');
      }
    } catch(e) {
      msgs[msgIndex] = { ...msgs[msgIndex], wikiSaving: false };
      set({ agentMessages: msgs });
      renderAgentMessages();
      showToast('保存失败：' + e.message, 'error');
    }
  },

  cancelWikiSave(msgIndex) {
    const msgs = state.agentMessages || [];
    const m = msgs[msgIndex];
    if (!m) return;
    msgs[msgIndex] = { ...m, showWikiForm: false };
    set({ agentMessages: msgs });
    renderAgentMessages();
  },

  async toggleOpsLog() {
    _opsLogOpen = !_opsLogOpen;
    if (_opsLogOpen) {
      _renderOpsLogPanel(null); // show loading state first
      try {
        const repo = state.activeRepo;
        if (!repo) { showToast('请先选择知识库', 'warn'); _opsLogOpen = false; return; }
        const res = await fetch(`/wiki/api/repos/${encodeURIComponent(repo)}/agent/ops-log`);
        const d   = await res.json();
        _opsLogData = d.records || [];
      } catch {
        _opsLogData = [];
      }
    } else {
      _opsLogData = null;
    }
    _renderOpsLogPanel(_opsLogData);
    const btn = qs('#ops-log-btn');
    if (btn) btn.classList.toggle('active', _opsLogOpen);
  },
  openFeedbackPanel() {
    _feedbackPanel = { open: true, text: '', pages: [..._mentionedPages] };
    _renderFeedbackPanel();
    setTimeout(() => qs('#feedback-ta')?.focus(), 50);
  },

  closeFeedbackPanel() {
    _feedbackPanel = { open: false, text: '', pages: [] };
    _renderFeedbackPanel();
  },

  async submitFeedback() {
    const text = (qs('#feedback-ta')?.value || '').trim();
    if (!text) { showToast('请输入知识内容', 'warning'); return; }
    const pages = [...(_feedbackPanel.pages || [])];
    const label = text.slice(0, 30) + (text.length > 30 ? '…' : '');
    const btn = qs('#feedback-submit-btn');
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const d = await api.agent.submitCorrection(state.activeRepo, {
        question: '知识反馈',
        wrong_answer: '',
        correction: text,
        source_pages: pages,
        source: 'know',
      });
      _feedbackPanel = { open: false, text: '', pages: [] };
      _renderFeedbackPanel();
      _mentionedPages = [];
      _renderMentionedChips();
      if (d.job_id) {
        const msgs = [...(state.agentMessages || [])];
        const cjIdx = msgs.length;
        msgs.push({ role: 'compile_job', jobId: d.job_id, label: label, source: 'know',
                    status: 'running', synthChips: {}, logLines: [], startedAt: Date.now() });
        set({ agentMessages: msgs });
        renderAgentMessages();
        _streamCompileJob(d.job_id, cjIdx);
      } else {
        showToast('知识反馈已提交', 'success');
      }
    } catch(e) {
      if (btn) { btn.disabled = false; btn.textContent = '提交知识'; }
      showToast('提交失败：' + e.message, 'error');
    }
  },

  async confirmQA(msgIndex) {
    const msg = state.agentMessages[msgIndex];
    if (!msg || msg.confirmed) return;
    state.agentMessages[msgIndex] = { ...msg, confirmed: true };
    renderAgentMessages();
    const question = state.agentMessages[msgIndex - 1]?.content || '';
    try {
      await api.agent.confirmQA(state.activeRepo, question, msg.content, msg.sources || []);
    } catch(_) { /* silent — positive feedback is best-effort */ }
  },

  openCorrectionPanel(msgIndex) {
    const msg = state.agentMessages[msgIndex];
    if (!msg) return;
    state.agentMessages[msgIndex] = { ...msg, correctionOpen: !msg.correctionOpen };
    renderAgentMessages();
    setTimeout(() => {
      const ta = document.querySelector(`#correction-ta-${msgIndex}`);
      if (ta) ta.focus();
    }, 40);
  },

  async submitCorrection(msgIndex) {
    const msg = state.agentMessages[msgIndex];
    if (!msg) return;
    const ta         = document.querySelector(`#correction-ta-${msgIndex}`);
    const correction = (ta?.value || '').trim();
    if (!correction) { toast('error', '请填写正确答案'); return; }

    const question   = state.agentMessages[msgIndex - 1]?.content || '';
    const wrongAnswer = msg.content;
    const srcPages    = msg.sources || [];

    state.agentMessages[msgIndex] = { ...msg, correctionSubmitting: true };
    renderAgentMessages();

    try {
      const d = await api.agent.submitCorrection(state.activeRepo, {
        question, wrong_answer: wrongAnswer, correction, source_pages: srcPages,
      });
      state.agentMessages[msgIndex] = {
        ...state.agentMessages[msgIndex],
        correctionOpen: false, correctionSubmitting: false,
        correctionDone: true, correctionJobId: d.job_id || null,
      };
      renderAgentMessages();
      toast('success', '修正已提交，知识库更新中…');
    } catch(e) {
      state.agentMessages[msgIndex] = { ...state.agentMessages[msgIndex], correctionSubmitting: false };
      renderAgentMessages();
      toast('error', '提交失败：' + e.message);
    }
  },

};

// ── Render ─────────────────────────────────────────────────────────
function render() {
  renderHeader();
  renderSidebar();
  renderViews();
}

function renderHeader() {
  const hasRepo = !!state.activeRepo;
  document.querySelectorAll('.nav-tab').forEach(t => {
    t.classList.toggle('active', t.dataset.view === state.activeView && hasRepo);
    t.classList.toggle('nav-tab-disabled', !hasRepo);
    t.setAttribute('tabindex', hasRepo ? '0' : '-1');
  });
  qs('#repo-name-label').textContent = state.activeRepo || '选择知识库';
  const wrap = qs('#hdr-settings-wrap');
  if (wrap) wrap.style.display = hasRepo ? '' : 'none';
}

function renderSidebar() {
  const tree = qs('#file-tree');
  if (!tree) return;
  if (!state.activeRepo) {
    tree.innerHTML = `<div class="tree-placeholder">请先选择或创建知识库</div>`;
    return;
  }
  if (state.searchResults !== null) { renderSearchTree(tree); return; }
  renderFileTree(tree);

  const stats = qs('#sidebar-stats');
  if (stats) {
    const n = (state.pages||[]).length;
    stats.textContent = `${n} 页面`;
  }
}

/** 安全高亮：先 split 再 esc，避免 XSS */
function _hlText(text, query) {
  if (!query || !text) return esc(text || '');
  const re = new RegExp('(' + query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
  return text.split(re).map((part, i) =>
    i % 2 === 1
      ? `<mark class="search-highlight">${esc(part)}</mark>`
      : esc(part)
  ).join('');
}

function renderSearchTree(container) {
  const results = state.searchResults || [];
  const q = (qs('#search-input')?.value || '').trim();
  if (!results.length) {
    container.innerHTML = `<div class="tree-placeholder">无搜索结果</div>`;
    return;
  }
  const totalHits = results.reduce((s, r) => s + (r.count || 1), 0);
  const header = `<div class="search-result-header">找到 ${results.length} 个页面 · ${totalHits} 处匹配</div>`;
  const items = results.map(r => {
    const titleHl   = _hlText(r.title, q);
    const snippetHl = r.snippet ? _hlText(r.snippet, q) : '';
    const countBadge = r.count > 1 ? `<span class="search-count-badge">${r.count} 处</span>` : '';
    return `
    <div class="search-result-item${state.activePage===r.path?' active':''}"
      onclick="actions.loadPage('${esc(r.path)}')">
      <div class="search-result-title">
        ${icon('file-text', 13)}
        <span>${titleHl}</span>
        ${countBadge}
      </div>
      ${snippetHl ? `<div class="search-result-snippet">${snippetHl}</div>` : ''}
    </div>`;
  }).join('');
  container.innerHTML = header + items;
  lucide.createIcons({ nodes:[container] });
}

function renderFileTree(container) {
  const pages = state.pages || [];
  if (!pages.length) {
    container.innerHTML = `<div class="tree-placeholder">暂无页面，点击 + 新建</div>`;
    return;
  }

  /**
   * Split pageList into {_pages, _children} using `prefix` to determine
   * current depth. prefix grows as we recurse (e.g. 'pages/' → 'pages/会员体系/').
   */
  function buildNode(pageList, prefix) {
    const node = { _pages: [], _children: {} };
    for (const p of pageList) {
      const rel   = p.path.slice(prefix.length);   // strip current prefix
      const slash = rel.indexOf('/');
      if (slash === -1) {
        node._pages.push(p);                        // file at this level
      } else {
        const folder = rel.slice(0, slash);
        (node._children[folder] = node._children[folder] || []).push(p);
      }
    }
    return node;
  }

  function renderNode(node, depth, prefix) {
    const pl = 16 + depth * 14;
    let h = '';

    for (const p of node._pages) {
      const name = p.title || p.path.split('/').pop().replace('.md', '');
      h += `<div class="tree-item${state.activePage === p.path ? ' active' : ''}"
        style="padding-left:${pl}px"
        onclick="actions.loadPage('${esc(p.path)}')">
        ${icon('file-text', 13)}<span class="tree-item-name">${esc(name)}</span>
      </div>`;
    }

    for (const [folder, children] of Object.entries(node._children)) {
      const subPrefix = prefix + folder + '/';
      const subNode   = buildNode(children, subPrefix);
      const count     = children.length;
      h += `<div class="tree-folder" style="padding-left:${pl - 4}px"
        onclick="this.classList.toggle('collapsed');this.nextElementSibling.style.display=this.classList.contains('collapsed')?'none':'block'">
        ${icon('chevron-down', 12, 'class="chevron"')}
        <span>${esc(folder)}</span>
        <span class="cat-count">${count}</span>
      </div><div class="tree-group">`;
      h += renderNode(subNode, depth + 1, subPrefix);
      h += `</div>`;
    }
    return h;
  }

  const root = buildNode(pages, 'pages/');
  container.innerHTML = renderNode(root, 0, 'pages/') ||
    `<div class="tree-placeholder">暂无页面</div>`;
  lucide.createIcons({ nodes: [container] });
}

function renderViews() {
  ['wiki','graph','materials','agent'].forEach(v => {
    const el = qs(`#view-${v}`);
    if (!el) return;
    const active = v === state.activeView;
    el.classList.toggle('hidden', !active);
    el.style.display = active ? '' : 'none';
  });

  if (state.activeView === 'wiki')      renderWikiView();
  if (state.activeView === 'materials') renderMaterialsView();
  if (state.activeView === 'agent')     { renderAgentMessages(); evalActions.onViewOpen(); }
  if (state.activeView === 'graph' && state.graphData && !state.graphRendered) {
    drawGraph(state.graphData);
  }

  const rp = qs('#right-panel');
  if (rp) {
    const show = state.activeView === 'wiki' && !!state.pageData;
    rp.style.display = show ? 'flex' : 'none';
    if (show) renderRightPanel();
  }
}

function renderWikiView() {
  const empty  = qs('#wiki-empty');
  const editor = qs('#wiki-editor');

  // ── Missing page ghost view ─────────────────────────────────────
  if (state.missingPage && !state.pageData) {
    empty.style.display  = 'none';
    editor.style.display = 'flex';
    qs('#editor-breadcrumb').textContent = state.missingPage.path;
    // Hide edit/save buttons for ghost view
    ['#btn-edit','#btn-save','#btn-cancel'].forEach(s => {
      const el = qs(s); if (el) el.style.display = 'none';
    });
    const preview  = qs('#markdown-preview');
    const textarea = qs('#markdown-textarea');
    preview.style.display  = 'block';
    textarea.style.display = 'none';
    const name = esc(state.missingPage.name);
    const path = esc(state.missingPage.path);
    preview.innerHTML = `
      <div class="missing-page-view">
        <div class="missing-page-icon">${icon('file-question', 36)}</div>
        <h2 class="missing-page-title">「${name}」页面尚未创建</h2>
        <p class="missing-page-hint">
          此页面被其他知识页面引用，但还没有对应的内容。<br>
          可以手动新建，或编译包含相关内容的素材后自动生成。
        </p>
        <div class="missing-page-actions">
          <button class="btn btn-primary" onclick="actions.createMissingPage(${JSON.stringify(state.missingPage.path)}, ${JSON.stringify(state.missingPage.name)})">
            ${icon('plus', 13)} 新建此页面
          </button>
          <button class="btn btn-ghost" onclick="history.back()">
            ${icon('arrow-left', 13)} 返回
          </button>
        </div>
        <div class="missing-page-path">路径：<code>${path}</code></div>
      </div>`;
    lucide.createIcons({ nodes: [preview] });
    return;
  }

  if (!state.pageData) {
    empty.style.display  = 'flex';
    editor.style.display = 'none';
    return;
  }
  empty.style.display  = 'none';
  editor.style.display = 'flex';

  qs('#editor-breadcrumb').textContent = state.activePage || '';

  const btnEdit   = qs('#btn-edit');
  const btnSave   = qs('#btn-save');
  const btnCancel = qs('#btn-cancel');
  btnEdit.style.display   = state.editMode ? 'none'        : 'inline-flex';
  btnSave.style.display   = state.editMode ? 'inline-flex' : 'none';
  btnCancel.style.display = state.editMode ? 'inline-flex' : 'none';

  const preview  = qs('#markdown-preview');
  const textarea = qs('#markdown-textarea');

  if (state.editMode) {
    preview.style.display  = 'none';
    textarea.style.display = 'block';
    if (textarea.value !== state.editContent) textarea.value = state.editContent;
  } else {
    preview.style.display  = 'block';
    textarea.style.display = 'none';
    renderMarkdown(preview, state.pageData.content);
  }
  lucide.createIcons({ nodes: [qs('#wiki-editor')] });
}

/** Replace [[Page]] / [[Page|Label]] with anchor tags, then parse Markdown. */
/**
 * Build a name→fullPath index from state.pages.
 * Keys: file stem, full rel-path (no pages/ prefix, no .md), and page title.
 * Called whenever state.pages changes.
 */
function _buildPageNameIndex(pages) {
  const idx = {};
  for (const p of (pages || [])) {
    const fullPath = p.path; // e.g. "pages/会员体系/会员分级规则.md"
    if (!fullPath) continue;
    // stem: last path segment without .md
    const stem = fullPath.split('/').pop().replace(/\.md$/, '');
    // rel: path relative to pages/ without .md
    const rel  = fullPath.replace(/^pages\//, '').replace(/\.md$/, '');
    idx[stem] = fullPath;
    idx[rel]  = fullPath;
    // title (may differ from stem)
    if (p.title && p.title !== stem && p.title !== 'Untitled') {
      idx[p.title] = fullPath;
    }
  }
  return idx;
}

/**
 * Resolve a [[link-target]] string to a full page path using the index.
 * Lookup order:
 *  1. Exact match in index (stem, rel-path, or title)
 *  2. Stem of the given string (in case the LLM wrote "一级域/页面名")
 *  3. Fallback: pages/<page>.md
 */
function _resolveWikiLink(page) {
  const idx = state.pageNameIndex || {};
  if (idx[page]) return idx[page];
  const stem = page.split('/').pop();
  if (idx[stem]) return idx[stem];
  return `pages/${page}.md`;
}

function _wikiLinksToHtml(md) {
  const processed = md.replace(
    /\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g,
    (_, page, label) => {
      const disp = label || page.split('/').pop(); // display: last segment or label
      const path = _resolveWikiLink(page.trim());
      return `<a class="wiki-link" data-path="${esc(path)}" title="${esc(path)}">${esc(disp)}</a>`;
    });
  return marked.parse(processed);
}

/** Bind click handlers on all .wiki-link anchors inside a container element. */
function _bindWikiLinks(container) {
  // [[wiki-links]] rendered by _wikiLinksToHtml — use stored data-path
  container.querySelectorAll('.wiki-link').forEach(a =>
    a.addEventListener('click', e => {
      e.preventDefault();
      actions.loadPage(a.dataset.path);
    }));

  // Regular markdown <a href> — intercept internal links to keep SPA navigation
  container.querySelectorAll('a[href]:not(.wiki-link)').forEach(a => {
    const href = (a.getAttribute('href') || '').trim();
    if (href.startsWith('http') || href.startsWith('//') || href.startsWith('mailto:')) return;

    // Try to resolve as an internal page reference
    const resolved = (() => {
      // Already a full pages/... path
      if (href.startsWith('pages/')) return href.endsWith('.md') ? href : href + '.md';
      // Bare .md file
      if (href.endsWith('.md')) return `pages/${href}`;
      // Try name index (handles bare Chinese page names as hrefs)
      const byIdx = _resolveWikiLink(href);
      if (byIdx !== `pages/${href}.md`) return byIdx; // found in index
      // Fallback
      return `pages/${href}.md`;
    })();

    a.addEventListener('click', e => {
      e.preventDefault();
      actions.loadPage(resolved);
    });
    a.style.cursor = 'pointer';
    if (!a.title) a.title = resolved;
  });
}

function renderMarkdown(el, md) {
  el.innerHTML = _wikiLinksToHtml(md);
  _bindWikiLinks(el);
}

function renderRightPanel() {
  const page = state.pageData;
  if (!page) return;

  const tagsEl = qs('#page-tags');
  if (tagsEl) {
    tagsEl.innerHTML = page.tags?.length
      ? page.tags.map(t=>`<span class="tag-pill">#${esc(t)}</span>`).join('')
      : `<span class="panel-empty">无标签</span>`;
  }

  const metaEl = qs('#page-meta');
  if (metaEl) {
    metaEl.innerHTML = `
      <div class="meta-row"><strong>字符</strong><span>${(page.word_count||0).toLocaleString()}</span></div>
      <div class="meta-row"><strong>修改</strong><span>${fmtDate(page.updated_at)}</span></div>
      <div class="meta-row"><strong>链接</strong><span>${(page.links||[]).length}</span></div>`;
  }

  const blEl = qs('#backlinks-list');
  if (blEl && state.graphData) {
    const nodeId = (state.activePage || '')
      .replace(/^pages\//, '').replace(/\.md$/, '');

    // True backlinks: edges where this page is the TARGET (other pages link TO us)
    const trueBacklinks = [];
    // Outgoing links: edges where this page is the SOURCE (we link TO others)
    const outgoing = [];

    for (const e of state.graphData.edges||[]) {
      const s = typeof e.source==='object'?e.source.id:e.source;
      const t = typeof e.target==='object'?e.target.id:e.target;
      if (t === nodeId) {
        const node = state.graphData.nodes.find(n=>n.id===s);
        if (node && !trueBacklinks.find(b=>b.id===node.id)) trueBacklinks.push(node);
      } else if (s === nodeId) {
        const node = state.graphData.nodes.find(n=>n.id===t);
        if (node && !outgoing.find(b=>b.id===node.id)) outgoing.push(node);
      }
    }

    // True backlink count also includes nav-hub links (index.md),
    // read from node weight: weight = 1 + backlinks*2
    const thisNode = state.graphData.nodes.find(n=>n.id===nodeId);
    const totalBacklinks = thisNode ? Math.max(0, Math.round(((thisNode.weight||1)-1)/2)) : trueBacklinks.length;

    const renderItem = n => `<div class="backlink-item" onclick="actions.loadPage('${esc(n.path)}')">
      ${icon('file-text',12)}<span>${esc(n.title||n.id)}</span></div>`;

    let html = '';
    if (trueBacklinks.length || totalBacklinks > 0) {
      const navExtra = totalBacklinks - trueBacklinks.length;
      html += `<div class="bl-section-label">被引用 ${totalBacklinks} 次${navExtra > 0 ? `（含导航页 ${navExtra}）` : ''}</div>`;
      html += trueBacklinks.map(renderItem).join('') ||
        `<span class="panel-empty" style="font-size:11px">（来自导航索引页，图谱不显示）</span>`;
    } else {
      html += `<span class="panel-empty">无反向链接</span>`;
    }
    if (outgoing.length) {
      html += `<div class="bl-section-label" style="margin-top:8px">本页引出 ${outgoing.length} 个链接</div>`;
      html += outgoing.map(renderItem).join('');
    }
    blEl.innerHTML = html;
    lucide.createIcons({ nodes: [blEl] });
  }
}

// ── Prism Agent rendering ──────────────────────────────────────────
function renderAgentMessages() {
  const container = qs('#agent-messages');
  if (!container) return;

  if (!state.agentMessages.length) {
    container.innerHTML = `
      <div class="agent-welcome">
        <div class="agent-welcome-icon"><i data-lucide="cpu"></i></div>
        <div class="agent-welcome-title">Prism Agent 已就绪</div>
        <div class="agent-welcome-sub">向我提问知识内容，或指令运行知识质检、生成新页面；输入 @ 可引用页面作为上下文</div>
      </div>`;
    lucide.createIcons({ nodes:[container] });
    return;
  }

  const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;

  container.innerHTML = state.agentMessages.map((m, idx) => {
    if (m.role === 'eval')        return _renderEvalMsgRow(m);
    if (m.role === 'compile_job') return _renderCompileJobCard(m, idx);

    const isUser = m.role === 'user';
    let content;
    if (isUser) {
      content = `<p>${esc(m.content).replace(/\n/g,'<br>')}</p>`;
    } else if (m.streaming) {
      if (m.thinking && !m.content) {
        content = `<div class="msg-thinking"><span class="thinking-dots"><span></span><span></span><span></span></span>正在检索知识库…</div>`;
      } else {
        content = _wikiLinksToHtml(m.content) || '<span class="spinner-xs"></span>';
      }
    } else {
      content = m.content ? _wikiLinksToHtml(m.content) : '';
    }

    // Source chips (shown after streaming ends)
    const sourcesHtml = (!isUser && !m.streaming && m.sources?.length) ? `
      <div class="msg-sources">
        ${m.sources.map(p => {
          const name = p.split('/').pop().replace('.md','');
          return `<span class="source-chip">${icon('file-text',10)} ${esc(name)}</span>`;
        }).join('')}
      </div>` : '';

    // Inline correction panel
    const corrPanelHtml = (!isUser && !m.streaming && m.correctionOpen) ? `
      <div class="correction-panel">
        <div class="correction-panel-hd">
          ${icon('pencil',12)} 提供正确知识
        </div>
        <div class="correction-ref">"${esc((m.content||'').slice(0,80))}${(m.content||'').length>80?'…':''}"</div>
        <textarea id="correction-ta-${idx}" class="correction-ta"
          placeholder="正确答案是…" rows="3"></textarea>
        <div class="correction-actions">
          <button class="btn-xs" onclick="actions.openCorrectionPanel(${idx})">取消</button>
          <button class="btn-xs btn-ai-gen${m.correctionSubmitting?' disabled':''}"
            onclick="actions.submitCorrection(${idx})"
            ${m.correctionSubmitting?'disabled':''}>
            ${m.correctionSubmitting ? icon('loader',11)+' 提交中…' : icon('send',11)+' 提交修正'}
          </button>
        </div>
      </div>` : '';

    // Inline wiki-save title form
    const wikiFormHtml = (!isUser && !m.streaming && m.showWikiForm && !m.wikiSaved) ? `
      <div class="wiki-save-form">
        <input id="wiki-title-${idx}" class="wiki-save-input" type="text"
          placeholder="为这条知识取个标题…"
          value=""
          onkeydown="if(event.key==='Enter'){event.preventDefault();actions.saveQAToWikiConfirm(${idx})}if(event.key==='Escape'){actions.cancelWikiSave(${idx})}">
        <div class="wiki-save-btns">
          <button class="btn-xs" onclick="actions.cancelWikiSave(${idx})">取消</button>
          <button class="btn-xs btn-ai-gen" onclick="actions.saveQAToWikiConfirm(${idx})">
            ${icon('bookmark',11)} 确认存入
          </button>
        </div>
      </div>` : '';

    // Action bar (only for finished agent messages)
    const actionBar = (!isUser && !m.streaming) ? `
      <div class="msg-actions">
        ${m.correctionDone
          ? `<span class="msg-corrected-badge">${icon('check-circle',10)} 已提交修正</span>`
          : `<button class="btn-xs msg-correct-btn" onclick="actions.openCorrectionPanel(${idx})" title="纠正这条回答">
               ${icon('pencil',11)} 纠正
             </button>`
        }
        <button class="btn-xs msg-confirm-btn${m.confirmed?' confirmed':''}"
          onclick="${m.confirmed?'':(`actions.confirmQA(${idx})`)}"
          ${m.confirmed?'disabled':''}
          title="${m.confirmed?'已确认准确':'标记回答准确'}">
          ${icon(m.confirmed?'check-circle':'thumbs-up',11)} ${m.confirmed?'已确认':'准确'}
        </button>
        ${m.wikiSaved
          ? `<span class="wiki-saved-badge">${icon('check',10)} 已存入 Wiki</span>`
          : m.wikiSaving
            ? `<span class="wiki-saving-badge">${icon('loader',10)} 存入中…</span>`
            : `<button class="btn-xs${m.showWikiForm?' active':''}" onclick="actions.saveQAToWiki(${idx})" title="存入 Wiki">
                 ${icon('bookmark',11)} 存入 Wiki
               </button>`
        }
      </div>` : '';

    return `
      <div class="message${isUser?' user':''}">
        <div class="msg-avatar">${icon(isUser?'user':'cpu',13)}</div>
        <div class="msg-body${m.streaming?' streaming':''}">
          ${content}${sourcesHtml}${corrPanelHtml}${wikiFormHtml}${actionBar}
        </div>
      </div>`;
  }).join('');

  lucide.createIcons({ nodes:[container] });
  _bindWikiLinks(container);
  if (atBottom) container.scrollTop = container.scrollHeight;
}

// ─── Compile Job Card ─────────────────────────────────────────────────────────

function _renderCompileJobCard(msg, idx) {
  const label  = _escHtml(msg.label || '知识处理');
  const status = msg.status || 'running';
  const chips  = msg.synthChips  || {};
  const logs   = msg.logLines    || [];
  const pages  = msg.pagesCreated|| [];
  const srcMap = { wiki:'bookmark', wiki_save:'bookmark', corr:'pencil', correction:'pencil', know:'message-square', feedback:'message-square', eval:'flask-conical' };
  const sourceIcon  = srcMap[msg.source] || 'database';
  const statusLabel = { running:'写入知识库中…', done:'已写入知识库', error:'写入失败', cancelled:'已取消' }[status] || '';

  const chipsHtml = Object.keys(chips).length
    ? '<div class="cjc-chips">' + Object.entries(chips).map(([p,s]) => {
        const n = p.split('/').pop().replace('.md','');
        return `<span class="cjc-chip cjc-chip-${s}" title="${_escHtml(p)}">${_escHtml(n)}</span>`;
      }).join('') + '</div>'
    : '';

  const logsHtml = logs.length
    ? '<div class="cjc-logs">' + logs.slice(-4).map(l => `<div class="cjc-log">${_escHtml(l)}</div>`).join('') + '</div>'
    : '';

  const pagesHtml = (status === 'done' && pages.length)
    ? '<div class="cjc-pages">' +
      (msg.nNew     ? `<span class="cjc-pages-new">+${msg.nNew} 新建</span>` : '') +
      (msg.nUpdated ? `<span class="cjc-pages-upd">↻${msg.nUpdated} 更新</span>` : '') +
      pages.map(p => {
        const n = p.split('/').pop().replace('.md','');
        return `<span class="cjc-page-chip" onclick="actions.loadPage('${_escHtml(p)}')" title="${_escHtml(p)}">${_escHtml(n)}</span>`;
      }).join('') + '</div>'
    : '';

  return `
    <div class="message">
      <div class="msg-avatar">${icon(sourceIcon, 13)}</div>
      <div class="cjc-card cjc-${status}" id="cjc-${idx}">
        <div class="cjc-header">
          <span class="cjc-ico${status==='running'?' cjc-spin':''}">${{running:'⟳',done:'✓',error:'✗',cancelled:'◼'}[status]||'⟳'}</span>
          <span class="cjc-label">${label}</span>
          <span class="cjc-status">${_escHtml(statusLabel)}</span>
        </div>
        ${chipsHtml}${logsHtml}${pagesHtml}
      </div>
    </div>`;
}

async function _streamCompileJob(jobId, msgIdx) {
  const repo = state.activeRepo;
  if (!repo || !jobId) return;
  try {
    const resp = await fetch(`/wiki/api/repos/${encodeURIComponent(repo)}/compile/${encodeURIComponent(jobId)}/stream`);
    if (!resp.ok) return;
    const reader = resp.body.getReader();
    const dec    = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const part of parts) {
        if (!part.startsWith('data:')) continue;
        try {
          const ev = JSON.parse(part.slice(5).trim());
          _handleCompileJobEvent(ev, msgIdx);
          if (['done', 'error', 'cancelled'].includes(ev.type)) { reader.cancel(); return; }
        } catch (_) {}
      }
    }
  } catch (e) {
    _handleCompileJobEvent({ type: 'error', message: e.message }, msgIdx);
  }
}

function _handleCompileJobEvent(ev, msgIdx) {
  if (ev.type === 'heartbeat') return;
  const msgs = state.agentMessages || [];
  const m = msgs[msgIdx];
  if (!m || m.role !== 'compile_job') return;

  if (ev.type === 'synth_init' && ev.pages) {
    ev.pages.forEach(p => { m.synthChips[p.path] = 'pending'; });
  } else if (ev.type === 'synth_page_start' && ev.path) {
    m.synthChips[ev.path] = 'running';
  } else if (ev.type === 'synth_page_done' && ev.path) {
    m.synthChips[ev.path] = 'done';
  } else if ((ev.type === 'log' || ev.type === 'progress') && ev.message) {
    m.logLines.push(ev.message);
    if (m.logLines.length > 8) m.logLines.shift();
  } else if (ev.type === 'done') {
    m.status       = 'done';
    m.pagesCreated = ev.pages_created || [];
    m.nNew         = ev.n_new     || 0;
    m.nUpdated     = ev.n_updated || 0;
    if (state.activeRepo) actions.loadPages().catch(() => {});
    const summary = m.nNew || m.nUpdated
      ? `已写入：新建 ${m.nNew} 页，更新 ${m.nUpdated} 页`
      : '知识已写入';
    showToast(summary, 'success');
  } else if (ev.type === 'error') {
    m.status = 'error';
    if (ev.message) m.logLines.push('✕ ' + ev.message);
  } else if (ev.type === 'cancelled') {
    m.status = 'cancelled';
  }

  set({ agentMessages: msgs });
  const card = qs(`#cjc-${msgIdx}`);
  if (card) _repaintCompileCard(card, m);
  else renderAgentMessages();
}

function _repaintCompileCard(card, m) {
  const status = m.status || 'running';
  card.className = `cjc-card cjc-${status}`;
  const ico = card.querySelector('.cjc-ico');
  if (ico) {
    ico.textContent = { running:'⟳', done:'✓', error:'✗', cancelled:'◼' }[status] || '⟳';
    ico.className   = `cjc-ico${status === 'running' ? ' cjc-spin' : ''}`;
  }
  const st = card.querySelector('.cjc-status');
  if (st) st.textContent = { running:'写入知识库中…', done:'已写入知识库', error:'写入失败', cancelled:'已取消' }[status] || '';

  const chips = m.synthChips || {};
  const chipKeys = Object.keys(chips);
  if (chipKeys.length) {
    let el = card.querySelector('.cjc-chips');
    if (!el) { el = document.createElement('div'); el.className = 'cjc-chips'; card.appendChild(el); }
    el.innerHTML = chipKeys.map(p => {
      const s = chips[p], n = p.split('/').pop().replace('.md', '');
      return `<span class="cjc-chip cjc-chip-${s}" title="${_escHtml(p)}">${_escHtml(n)}</span>`;
    }).join('');
  }
  const logs = m.logLines || [];
  if (logs.length) {
    let el = card.querySelector('.cjc-logs');
    if (!el) { el = document.createElement('div'); el.className = 'cjc-logs'; card.appendChild(el); }
    el.innerHTML = logs.slice(-4).map(l => `<div class="cjc-log">${_escHtml(l)}</div>`).join('');
  }

  // Show pages created after done
  const pages = m.pagesCreated || [];
  if (status === 'done' && pages.length) {
    let el = card.querySelector('.cjc-pages');
    if (!el) { el = document.createElement('div'); el.className = 'cjc-pages'; card.appendChild(el); }
    el.innerHTML =
      (m.nNew     ? `<span class="cjc-pages-new">+${m.nNew} 新建</span>` : '') +
      (m.nUpdated ? `<span class="cjc-pages-upd">↻${m.nUpdated} 更新</span>` : '') +
      pages.map(p => {
        const n = p.split('/').pop().replace('.md','');
        return `<span class="cjc-page-chip" onclick="actions.loadPage('${_escHtml(p)}')" title="${_escHtml(p)}">${_escHtml(n)}</span>`;
      }).join('');
  }
}

// ─── Feedback Panel ───────────────────────────────────────────────────────────

function _renderFeedbackPanel() {
  const panel = qs('#agent-feedback-panel');
  if (!panel) return;
  if (!_feedbackPanel.open) { panel.style.display = 'none'; return; }
  panel.style.display = 'flex';

  const savedText = (qs('#feedback-ta')?.value) || _feedbackPanel.text || '';
  const chips = (_feedbackPanel.pages || []).map(p => {
    const name = p.split('/').pop().replace('.md', '');
    return `<span class="mentioned-chip">${_escHtml(name)}<button class="mentioned-chip-rm" onclick="removeFeedbackPage('${_escHtml(p)}')" title="移除">×</button></span>`;
  }).join('');

  panel.innerHTML = `
    <div class="fp-header">
      <span class="fp-title">${icon('message-square', 14)} 反馈知识</span>
      <button class="btn btn-ghost btn-xs fp-close" onclick="actions.closeFeedbackPanel()" title="关闭">${icon('x', 12)}</button>
    </div>
    <div class="fp-hint">输入正确的知识内容，Prism 会将其编译整合到知识库</div>
    <textarea class="fp-ta" id="feedback-ta" placeholder="请输入正确的知识内容…&#10;例：机构养老服务的申请条件是…" rows="4">${_escHtml(savedText)}</textarea>
    ${chips ? `<div class="fp-cited"><span class="fp-cited-label">引用页面：</span>${chips}</div>` : `<div class="fp-hint-sm">💡 在输入框中使用 @ 引用页面，再点"反馈知识"可带上上下文</div>`}
    <div class="fp-actions">
      <button class="btn btn-ghost btn-sm" onclick="actions.closeFeedbackPanel()">取消</button>
      <button class="btn btn-primary btn-sm" id="feedback-submit-btn" onclick="actions.submitFeedback()">
        ${icon('upload', 13)} 提交知识
      </button>
    </div>`;
  lucide.createIcons({ nodes: [panel] });
}

function removeFeedbackPage(path) {
  _feedbackPanel.pages = (_feedbackPanel.pages || []).filter(p => p !== path);
  _renderFeedbackPanel();
}

// ─── Ops Log Panel ────────────────────────────────────────────────────────────

const _SRC_LABELS = {
  eval:     { label: '评测写入', icon: 'flask-conical',  cls: 'ops-src-eval' },
  wiki:     { label: '存入Wiki', icon: 'bookmark',        cls: 'ops-src-wiki' },
  corr:     { label: '纠错反馈', icon: 'pencil',          cls: 'ops-src-corr' },
  know:     { label: '知识反馈', icon: 'message-square',  cls: 'ops-src-know' },
  // legacy: pre-v2.2 records stored source_type as "feedback"
  feedback: { label: '知识反馈', icon: 'message-square',  cls: 'ops-src-know' },
};
const _SRC_FALLBACK = { label: '编译任务', icon: 'database', cls: 'ops-src-know' };
const _STATUS_LABELS = { done: '已完成', running: '运行中', error: '失败', cancelled: '已取消', interrupted: '已中断' };

function _renderOpsLogPanel(records) {
  const panel = qs('#agent-ops-log-panel');
  if (!panel) return;
  if (!_opsLogOpen) { panel.style.display = 'none'; return; }
  panel.style.display = 'flex';

  if (records === null) {
    panel.innerHTML = `
      <div class="ops-header">
        <span class="ops-title">${icon('scroll-text', 14)} 知识运营日志</span>
        <button class="btn btn-ghost btn-xs" onclick="actions.toggleOpsLog()">${icon('x', 12)}</button>
      </div>
      <div class="ops-loading">${icon('loader', 14)} 加载中…</div>`;
    lucide.createIcons({ nodes: [panel] });
    return;
  }

  const rows = records.length === 0
    ? '<div class="ops-empty">暂无记录</div>'
    : records.map(r => {
        const src   = _SRC_LABELS[r.source_type] || _SRC_FALLBACK;
        const stat  = r.status;
        const statL = _STATUS_LABELS[stat] || stat;
        const date  = (r.created_at || '').slice(0, 16).replace('T', ' ');
        const pages = (r.pages_created || []);
        const statIcon = { done: '✓', running: '…', error: '✗', cancelled: '◼', interrupted: '⚡' }[stat] || '';
        const nBadge = stat === 'done' && (r.n_new || r.n_updated)
          ? (r.n_new     ? `<span class="ops-n-new">+${r.n_new}</span>` : '') +
            (r.n_updated ? `<span class="ops-n-upd">↻${r.n_updated}</span>` : '')
          : '';
        const pagesHtml = pages.length
          ? pages.map(p => {
              const n = p.split('/').pop().replace('.md','');
              return `<span class="ops-page-chip" onclick="actions.loadPage('${_escHtml(p)}')" title="${_escHtml(p)}">${_escHtml(n)}</span>`;
            }).join('')
          : '';
        return `<div class="ops-row">
          <div class="ops-row-main">
            <span class="ops-src-badge ${src.cls}">${_escHtml(src.label)}</span>
            <span class="ops-label">${_escHtml(r.label || r.material || '编译任务')}</span>
          </div>
          <div class="ops-row-meta">
            <span class="ops-stat-badge ops-stat-${stat}">${statIcon} ${statL}</span>
            ${nBadge}
            <span class="ops-date">${date}</span>
          </div>
          ${(pagesHtml) ? `<div class="ops-pages">${pagesHtml}</div>` : ''}
        </div>`;
      }).join('');

  panel.innerHTML = `
    <div class="ops-header">
      <span class="ops-title">${icon('scroll-text', 14)} 知识运营日志</span>
      <button class="btn btn-ghost btn-xs ops-close" onclick="actions.toggleOpsLog()">${icon('x', 12)}</button>
    </div>
    <div class="ops-body">${rows}</div>`;
  lucide.createIcons({ nodes: [panel] });
}

// ─── @ Mention helpers ────────────────────────────────────────────────────────

function _handleMentionInput(ta) {
  const val = ta.value;
  const pos = ta.selectionStart;
  let atIdx = -1;
  for (let i = pos - 1; i >= 0; i--) {
    if (val[i] === '@') { atIdx = i; break; }
    if (val[i] === ' ' || val[i] === '\n') break;
  }
  if (atIdx === -1) { _dismissMentionDropdown(); return; }
  const query = val.slice(atIdx + 1, pos);
  if (query.length > 20) { _dismissMentionDropdown(); return; }
  _mentionCtx = { open: true, query, startIdx: atIdx };
  _fetchMentionResults(query);
}

async function _fetchMentionResults(q) {
  if (!state.activeRepo) return;
  try {
    const d = await api.agent.quickSearch(state.activeRepo, q || '');
    _mentionResults = d.pages || [];
    _renderMentionDropdown();
  } catch (_) {}
}

function _renderMentionDropdown() {
  const dd = qs('#agent-mention-dropdown');
  if (!dd) return;
  if (!_mentionCtx.open || !_mentionResults.length) { dd.style.display = 'none'; return; }
  dd.style.display = 'block';
  dd.innerHTML = _mentionResults.map(p => {
    const name = p.split('/').pop().replace('.md', '');
    return `<div class="mention-item" onclick="selectMentionPage('${_escHtml(p)}')">${icon('file-text', 11)} ${_escHtml(name)}</div>`;
  }).join('');
  lucide.createIcons({ nodes: [dd] });
}

function selectMentionPage(path) {
  const ta = qs('#agent-input');
  if (!ta || !_mentionCtx.open) return;
  const name   = path.split('/').pop().replace('.md', '');
  const val    = ta.value;
  const before = val.slice(0, _mentionCtx.startIdx);
  const after  = val.slice(ta.selectionStart);
  ta.value = before + `@${name} ` + after;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
  if (!_mentionedPages.includes(path)) _mentionedPages.push(path);
  _mentionCtx = { open: false, query: '', startIdx: -1 };
  _renderMentionDropdown();
  _renderMentionedChips();
  ta.focus();
}

function _dismissMentionDropdown() {
  _mentionCtx = { open: false, query: '', startIdx: -1 };
  const dd = qs('#agent-mention-dropdown');
  if (dd) dd.style.display = 'none';
}

function _renderMentionedChips() {
  const container = qs('#agent-mentioned-chips');
  if (!container) return;
  if (!_mentionedPages.length) { container.style.display = 'none'; return; }
  container.style.display = 'flex';
  container.innerHTML = _mentionedPages.map(p => {
    const name = p.split('/').pop().replace('.md', '');
    return `<span class="mentioned-chip">${_escHtml(name)}<button class="mentioned-chip-rm" onclick="removeMentionPage('${_escHtml(p)}')" title="移除">×</button></span>`;
  }).join('');
}

function removeMentionPage(path) {
  _mentionedPages = _mentionedPages.filter(p => p !== path);
  _renderMentionedChips();
}

// ─── Eval message rendering & interaction ────────────────────────────────────

function _renderEvalMsgRow(msg) {
  const dateStr = msg.createdAt
    ? new Date(msg.createdAt).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
    : '';
  return `
    <div class="message eval-msg-row">
      <div class="msg-avatar">${icon('cpu', 13)}</div>
      <div class="eval-msg-bubble" data-eval-id="${msg.evalId}" data-date-str="${dateStr}">
        ${_evalMsgInnerHtml(msg, dateStr)}
      </div>
    </div>`;
}

function _evalMsgInnerHtml(msg, dateStr) {
  const reviews = msg.reviews || {};
  const items   = msg.items   || [];
  const reviewed = Object.values(reviews).filter(r => r.review).length;
  const total    = items.length;

  // ── Applied / read-only view ──
  if (msg.status === 'applied') {
    const correct  = Object.values(reviews).filter(r => r.review === 'correct').length;
    const wrong    = Object.values(reviews).filter(r => r.review === 'wrong').length;
    const partial  = Object.values(reviews).filter(r => r.review === 'partial').length;
    const accuracy = total > 0 ? Math.round(correct / total * 100) : 0;
    return `
      <div class="eval-msg-header">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:13px;height:13px;flex-shrink:0"><path d="M8 2a6 6 0 100 12A6 6 0 008 2zm0 3v3.5l2 2"/></svg>
        <span class="eval-msg-title">评测完成</span>
        <span class="eval-msg-date">${dateStr}</span>
        <span style="flex:1"></span>
        <span class="eval-msg-status applied">已写入知识库</span>
      </div>
      <div class="eval-applied-stats">
        <div class="eval-stat-item correct"><span class="eval-stat-n">${correct}</span><span>正确</span></div>
        <div class="eval-stat-item wrong"><span class="eval-stat-n">${wrong}</span><span>错误</span></div>
        <div class="eval-stat-item partial"><span class="eval-stat-n">${partial}</span><span>部分</span></div>
        <div class="eval-stat-acc">${accuracy}%</div>
      </div>
      ${msg.result ? `<div class="eval-applied-detail">写入 ${msg.result.total_written} 页 · 修正 ${msg.result.total_corrected} 页</div>` : ''}
    `;
  }

  // ── Applying ──
  if (msg.status === 'applying') {
    return `
      <div class="eval-msg-header">
        <svg class="spin" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="width:13px;height:13px;flex-shrink:0"><circle cx="8" cy="8" r="6" stroke-dasharray="20 17"/></svg>
        <span class="eval-msg-title">正在写入知识库…</span>
      </div>
      <div class="eval-applying-log" id="eval-apply-log-${msg.evalId}"></div>
    `;
  }

  // ── Abandoned ──
  if (msg.status === 'abandoned') {
    return `
      <div class="eval-msg-header eval-msg-header-dim">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:13px;height:13px;flex-shrink:0"><circle cx="8" cy="8" r="6"/><line x1="5" y1="8" x2="11" y2="8"/></svg>
        <span class="eval-msg-title">评测集 · ${total} 条</span>
        <span class="eval-msg-date">${dateStr}</span>
        <span style="flex:1"></span>
        <span class="eval-msg-status abandoned">已放弃</span>
      </div>
      <div class="eval-msg-hint eval-msg-hint-dim">此评测集已放弃，内容未写入知识库</div>
    `;
  }

  // ── Review ──
  const canApply = reviewed === total && total > 0;
  const allCorrect = total > 0 && items.every(i => reviews[i.id]?.review === 'correct');

  const cardsHtml = items.map((item, idx) => {
    const stratLabel = {coverage:'覆盖测试', gap:'空白探测', boundary:'边界测试'}[item.strategy] || item.strategy || '通用';
    const q = item.question || `问题 ${idx + 1}`;
    const a = item.answer   || '（暂无回答）';
    const preview   = q.length > 55 ? q.slice(0, 55) + '…' : q;
    const verdict   = reviews[item.id]?.review;
    const badgeHtml = verdict
      ? `<span class="eval-card-review-badge eval-badge-${verdict}">${{correct:'✓ 正确', wrong:'✗ 错误', partial:'~ 部分'}[verdict]}</span>`
      : '';
    const sources = (item.source_pages || []).map(p =>
      `<span class="eval-source-tag">${_escHtml(p.split('/').pop().replace('.md',''))}</span>`
    ).join('');
    const corrVal = reviews[item.id]?.correction || '';
    const corrHidden = (verdict && verdict !== 'correct') ? '' : 'display:none';

    return `
      <div class="eval-card${verdict?' reviewed':''}" id="eval-card-${msg.evalId}-${item.id}" data-open="${idx===0?'1':'0'}" data-verdict="${verdict||''}">
          <div class="eval-card-row" onclick="evalToggleCard('${msg.evalId}','${item.id}',this)">
          <svg class="eval-card-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"
               style="width:12px;height:12px;flex-shrink:0;transition:transform .15s;${idx===0?'transform:rotate(90deg)':''}">
            <polyline points="6 3 11 8 6 13"/>
          </svg>
          <span class="eval-card-num">${String(idx+1).padStart(2,'0')}</span>
          <span class="eval-card-strat">${_escHtml(stratLabel)}</span>
          <span class="eval-card-row-preview">${_escHtml(preview)}</span>
          ${badgeHtml}
        </div>
        <div class="eval-card-body" style="${idx===0?'':'display:none'}">
          <div class="eval-card-q">${_escHtml(q)}</div>
          <div class="eval-card-answer">
            <div class="eval-card-answer-label">Prism Agent 回答</div>
            <div class="eval-card-answer-text">${_escHtml(a)}</div>
          </div>
          ${sources ? `<div class="eval-card-sources">${sources}</div>` : ''}
          <div class="eval-card-actions">
            <button class="eval-btn eval-btn-correct${verdict==='correct'?' active':''}"
              onclick="evalReviewMsg('${msg.evalId}','${item.id}','correct',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" style="width:12px;height:12px"><polyline points="2 8 6 12 14 4"/></svg> 正确
            </button>
            <button class="eval-btn eval-btn-wrong${verdict==='wrong'?' active':''}"
              onclick="evalReviewMsg('${msg.evalId}','${item.id}','wrong',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" style="width:12px;height:12px"><line x1="3" y1="3" x2="13" y2="13"/><line x1="13" y1="3" x2="3" y2="13"/></svg> 错误
            </button>
            <button class="eval-btn eval-btn-partial${verdict==='partial'?' active':''}"
              onclick="evalReviewMsg('${msg.evalId}','${item.id}','partial',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px"><path d="M3 8h10M8 3l2 5-2 5"/></svg> 部分正确
            </button>
          </div>
          <div class="eval-correction-msg" style="${corrHidden}">
            <textarea class="eval-correction-input" id="corr-${msg.evalId}-${item.id}"
              placeholder="请补充正确答案…" rows="2"
              oninput="evalSyncCorr('${msg.evalId}','${item.id}',this.value)">${_escHtml(corrVal)}</textarea>
          </div>
        </div>
      </div>`;
  }).join('');

  return `
    <div class="eval-msg-header">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:13px;height:13px;flex-shrink:0"><path d="M9 2H5a1 1 0 00-1 1v10a1 1 0 001 1h6a1 1 0 001-1V6l-3-4z"/><polyline points="9 2 9 6 13 6"/></svg>
      <span class="eval-msg-title">评测集 · ${total} 条</span>
      <span class="eval-msg-date">${dateStr}</span>
      <span style="flex:1"></span>
      <span class="eval-msg-status review">待评审</span>
      <button class="btn btn-ghost btn-xs eval-expand-btn" onclick="evalExpandMsg('${msg.evalId}')" title="展开全屏评审">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:13px;height:13px"><polyline points="10 2 14 2 14 6"/><polyline points="6 14 2 14 2 10"/><line x1="14" y1="2" x2="9" y2="7"/><line x1="2" y1="14" x2="7" y2="9"/></svg>
      </button>
    </div>
    <div class="eval-msg-cards">${cardsHtml}</div>
    <div class="eval-msg-actions">
      <button class="btn btn-ghost btn-xs" onclick="evalSelectAllMsg('${msg.evalId}','correct')">
        ${allCorrect ? '取消全选' : '全选正确'}
      </button>
      <span class="eval-msg-progress">${reviewed} / ${total} 已评审</span>
      <div class="eval-csv-group">
        <button class="btn btn-ghost btn-xs eval-csv-btn" onclick="evalExportCsv('${msg.evalId}')" title="导出 CSV，离线填写后导入">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:12px;height:12px"><path d="M3 12h10M8 3v7M5 7l3 3 3-3"/></svg>
          导出 CSV
        </button>
        <label class="btn btn-ghost btn-xs eval-csv-btn" title="导入填写好的 CSV">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:12px;height:12px"><path d="M3 12h10M8 10V3M5 6l3-3 3 3"/></svg>
          导入 CSV
          <input type="file" accept=".csv" style="display:none" onchange="evalImportCsv('${msg.evalId}',this)">
        </label>
      </div>
      <button class="btn btn-ghost btn-xs eval-btn-abandon" onclick="evalAbandonMsg('${msg.evalId}')" title="放弃本次评审，不写入知识库">
        放弃评审
      </button>
      <button class="btn btn-primary btn-sm" onclick="evalApplyMsg('${msg.evalId}')" ${canApply?'':'disabled'}
        title="${canApply?'':'请完成全部评审后再提交'}">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="width:13px;height:13px"><polyline points="2 8 6 12 14 4"/></svg>
        确认写入（${reviewed}/${total}）
      </button>
    </div>
  `;
}

// ── Interaction handlers — declared as hoisted functions ─────────────────────

/* ── Fullscreen eval workspace ─────────────────────────────────────── */

function evalExpandMsg(evalId) {
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg || msg.status !== 'review') return;

  const view = qs('#view-agent');
  const fs   = qs('#eval-fullscreen');
  if (!view || !fs) return;

  // ── Build fullscreen content ──
  const items   = msg.items || [];
  const reviews = msg.reviews || {};
  const dateStr = msg.createdAt
    ? new Date(msg.createdAt).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
    : '';

  // Header
  qs('#eval-fs-header').innerHTML = `
    <div class="eval-fs-title">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:14px;height:14px;flex-shrink:0"><path d="M9 2H5a1 1 0 00-1 1v10a1 1 0 001 1h6a1 1 0 001-1V6l-3-4z"/><polyline points="9 2 9 6 13 6"/></svg>
      <span>评测集 · ${items.length} 条</span>
      <span class="eval-fs-date">${dateStr}</span>
    </div>
    <button class="btn btn-ghost btn-xs eval-collapse-btn" onclick="evalCollapseFs()" title="收起">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:13px;height:13px"><polyline points="9 7 14 2"/><polyline points="7 9 2 14"/><polyline points="14 6 14 2 10 2"/><polyline points="2 10 2 14 6 14"/></svg>
      收起
    </button>
  `;

  // Cards
  const cardsEl = qs('#eval-fs-cards');
  cardsEl.innerHTML = items.map((item, idx) => {
    const stratLabel = {coverage:'覆盖测试', gap:'空白探测', boundary:'边界测试'}[item.strategy] || item.strategy || '通用';
    const q = item.question || `问题 ${idx + 1}`;
    const a = item.answer   || '（暂无回答）';
    const verdict   = reviews[item.id]?.review;
    const badgeHtml = verdict
      ? `<span class="eval-card-review-badge eval-badge-${verdict}">${{correct:'✓ 正确', wrong:'✗ 错误', partial:'~ 部分'}[verdict]}</span>`
      : `<span class="eval-card-review-badge" style="color:var(--text-4);font-size:10px">未评审</span>`;
    const corrVal   = reviews[item.id]?.correction || '';
    const corrStyle = (verdict && verdict !== 'correct') ? '' : 'display:none';
    const sources   = (item.source_pages || []).map(p =>
      `<span class="eval-source-tag">${_escHtml(p.split('/').pop().replace('.md',''))}</span>`
    ).join('');

    return `
      <div class="eval-fs-card${verdict?' reviewed':''}" id="eval-fsc-${item.id}" data-verdict="${verdict||''}">
        <div class="eval-fs-card-num">${String(idx+1).padStart(2,'0')}</div>
        <div class="eval-fs-card-main">
          <div class="eval-fs-card-meta">
            <span class="eval-card-strat">${_escHtml(stratLabel)}</span>
            ${badgeHtml}
            ${sources ? `<div class="eval-card-sources" style="margin:0">${sources}</div>` : ''}
          </div>
          <div class="eval-fs-q">${_escHtml(q)}</div>
          <div class="eval-fs-ans">
            <div class="eval-fs-ans-label">Prism Agent 回答</div>
            <div class="eval-fs-ans-text">${_escHtml(a)}</div>
          </div>
          <div class="eval-card-actions">
            <button class="eval-btn eval-btn-correct${verdict==='correct'?' active':''}"
              onclick="evalFsReview('${evalId}','${item.id}','correct',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" style="width:12px;height:12px"><polyline points="2 8 6 12 14 4"/></svg> 正确
            </button>
            <button class="eval-btn eval-btn-wrong${verdict==='wrong'?' active':''}"
              onclick="evalFsReview('${evalId}','${item.id}','wrong',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" style="width:12px;height:12px"><line x1="3" y1="3" x2="13" y2="13"/><line x1="13" y1="3" x2="3" y2="13"/></svg> 错误
            </button>
            <button class="eval-btn eval-btn-partial${verdict==='partial'?' active':''}"
              onclick="evalFsReview('${evalId}','${item.id}','partial',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px"><path d="M3 8h10M8 3l2 5-2 5"/></svg> 部分正确
            </button>
          </div>
          <div class="eval-correction-msg" id="fsc-corr-${item.id}" style="${corrStyle}">
            <textarea class="eval-correction-input" id="fsc-corr-ta-${item.id}"
              placeholder="请补充正确答案…" rows="2"
              oninput="evalFsSyncCorr('${evalId}','${item.id}',this.value)">${_escHtml(corrVal)}</textarea>
          </div>
        </div>
      </div>`;
  }).join('');

  // Actions bar
  const reviewed = Object.values(reviews).filter(r => r.review).length;
  const total    = items.length;
  const canApply = reviewed === total && total > 0;
  qs('#eval-fs-actions').innerHTML = `
    <button class="btn btn-ghost btn-xs" onclick="evalFsSelectAll('${evalId}','correct')">全选正确</button>
    <span class="eval-msg-progress">${reviewed} / ${total} 已评审</span>
    <div class="eval-csv-group">
      <button class="btn btn-ghost btn-xs eval-csv-btn" onclick="evalExportCsv('${evalId}')" title="导出 CSV，离线填写后导入">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:12px;height:12px"><path d="M3 12h10M8 3v7M5 7l3 3 3-3"/></svg>
        导出 CSV
      </button>
      <label class="btn btn-ghost btn-xs eval-csv-btn" title="导入填写好的 CSV">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" style="width:12px;height:12px"><path d="M3 12h10M8 10V3M5 6l3-3 3 3"/></svg>
        导入 CSV
        <input type="file" accept=".csv" style="display:none" onchange="evalImportCsv('${evalId}',this)">
      </label>
    </div>
    <button class="btn btn-ghost btn-xs eval-btn-abandon" onclick="evalFsAbandon('${evalId}')">放弃评审</button>
    <button class="btn btn-primary btn-sm" id="eval-fs-apply-btn" onclick="evalApplyMsg('${evalId}');evalCollapseFs();" ${canApply?'':'disabled'}
      title="${canApply?'':'请完成全部评审后再提交'}">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="width:13px;height:13px"><polyline points="2 8 6 12 14 4"/></svg>
      确认写入（${reviewed}/${total}）
    </button>
  `;

  // Store active evalId on container
  fs.dataset.evalId = evalId;

  // Show fullscreen, hide chat
  view.classList.add('eval-fs-mode');
  fs.style.display = 'flex';
}

function evalCollapseFs() {
  const view = qs('#view-agent');
  const fs   = qs('#eval-fullscreen');
  if (view) view.classList.remove('eval-fs-mode');
  if (fs)   fs.style.display = 'none';
  // Re-sync bubble in case reviews changed
  const evalId = fs?.dataset.evalId;
  if (evalId) {
    const msgs = state.agentMessages || [];
    const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
    if (msg) {
      const bubble = qs(`.eval-msg-bubble[data-eval-id="${evalId}"]`);
      if (bubble) {
        const dateStr = msg.createdAt
          ? new Date(msg.createdAt).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
          : '';
        bubble.innerHTML = _evalMsgInnerHtml(msg, dateStr);
      }
    }
  }
}

// Fullscreen review handler — same logic as evalReviewMsg but updates fs-card DOM
function evalFsReview(evalId, itemId, verdict, btn) {
  // Update state via the shared function
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;
  msg.reviews = msg.reviews || {};
  const corrTa = qs(`#fsc-corr-ta-${itemId}`);
  if (corrTa) msg.reviews[itemId] = msg.reviews[itemId] || {};
  msg.reviews[itemId] = { review: verdict, correction: corrTa?.value?.trim() || null };

  // DOM update for fs card
  const card = qs(`#eval-fsc-${itemId}`);
  if (card) {
    card.querySelectorAll('.eval-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    card.dataset.verdict = verdict;
    card.classList.toggle('reviewed', true);
    const badge = card.querySelector('.eval-card-review-badge');
    if (badge) {
      badge.textContent = {correct:'✓ 正确', wrong:'✗ 错误', partial:'~ 部分'}[verdict] || '';
      badge.className   = `eval-card-review-badge eval-badge-${verdict}`;
      badge.style.color = '';
      badge.style.fontSize = '';
    }
    const corrWrap = qs(`#fsc-corr-${itemId}`);
    if (corrWrap) corrWrap.style.display = (verdict === 'correct') ? 'none' : '';
  }

  // Update progress + apply button
  const reviewed = Object.values(msg.reviews).filter(r => r.review).length;
  const total    = (msg.items || []).length;
  const prog     = qs('#eval-fs-actions .eval-msg-progress');
  if (prog) prog.textContent = `${reviewed} / ${total} 已评审`;
  const applyBtn = qs('#eval-fs-apply-btn');
  if (applyBtn) {
    applyBtn.disabled = (reviewed < total);
    applyBtn.textContent = '';
    const svgEl = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svgEl.setAttribute('viewBox','0 0 16 16'); svgEl.setAttribute('fill','none');
    svgEl.setAttribute('stroke','currentColor'); svgEl.setAttribute('stroke-width','2');
    svgEl.setAttribute('style','width:13px;height:13px;display:inline');
    const poly = document.createElementNS('http://www.w3.org/2000/svg','polyline');
    poly.setAttribute('points','2 8 6 12 14 4'); svgEl.appendChild(poly);
    applyBtn.appendChild(svgEl);
    applyBtn.append(` 确认写入（${reviewed}/${total}）`);
  }
  const selBtn = qs('#eval-fs-actions .btn-ghost');
  if (selBtn && selBtn.textContent.trim() !== '放弃评审') {
    const allCorrect = (msg.items||[]).every(i => msg.reviews[i.id]?.review === 'correct');
    selBtn.textContent = allCorrect ? '取消全选' : '全选正确';
  }

  set({ agentMessages: msgs });
  _saveAgentHistory(state.activeRepoId, msgs);

  // Auto-advance
  if (verdict === 'correct' && card) {
    const all  = Array.from(qs('#eval-fs-cards').querySelectorAll('.eval-fs-card'));
    const idx  = all.indexOf(card);
    for (let i = idx + 1; i < all.length; i++) {
      if (!all[i].dataset.verdict) {
        all[i].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        break;
      }
    }
  }
}

function evalFsSyncCorr(evalId, itemId, value) {
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;
  msg.reviews = msg.reviews || {};
  msg.reviews[itemId] = msg.reviews[itemId] || {};
  msg.reviews[itemId].correction = value;
  const reviewed = Object.values(msg.reviews).filter(r => r.review).length;
  const total    = (msg.items || []).length;
  const btn = qs('#eval-fs-apply-btn');
  if (btn) btn.disabled = (reviewed < total);
  _saveAgentHistory(state.activeRepoId, msgs);
}

function evalFsSelectAll(evalId, verdict) {
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;
  msg.reviews = msg.reviews || {};
  const allMarked = (msg.items||[]).every(i => msg.reviews[i.id]?.review === verdict);
  if (allMarked) {
    (msg.items||[]).forEach(item => { delete msg.reviews[item.id]; });
  } else {
    (msg.items||[]).forEach(item => { msg.reviews[item.id] = { review: verdict }; });
  }
  // Re-render fullscreen
  const evalId2 = qs('#eval-fullscreen')?.dataset.evalId;
  if (evalId2) evalExpandMsg(evalId2);
}

function evalFsAbandon(evalId) {
  evalAbandonMsg(evalId);
  evalCollapseFs();
}

function evalAbandonMsg(evalId) {
  if (!confirm('放弃本次评审？评测结果将不会写入知识库，但可在聊天记录中查看。')) return;
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;
  msg.status = 'abandoned';
  set({ agentMessages: msgs });
  _saveAgentHistory(state.activeRepoId, msgs);
  const bubble = qs(`.eval-msg-bubble[data-eval-id="${evalId}"]`);
  if (bubble) {
    const dateStr = msg.createdAt
      ? new Date(msg.createdAt).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
      : '';
    bubble.innerHTML = _evalMsgInnerHtml(msg, dateStr);
  }
}

function evalSyncCorr(evalId, itemId, value) {
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;
  msg.reviews = msg.reviews || {};
  msg.reviews[itemId] = msg.reviews[itemId] || {};
  msg.reviews[itemId].correction = value;
  // Update apply button state without full re-render
  const reviewed = Object.values(msg.reviews).filter(r => r.review).length;
  const total    = (msg.items || []).length;
  const btn = qs(`.eval-msg-bubble[data-eval-id="${evalId}"] .btn-primary`);
  if (btn) btn.disabled = (reviewed < total);
  _saveAgentHistory(state.activeRepoId, msgs);
}

function evalToggleCard(evalId, itemId, rowEl) {
  const card = rowEl.closest('.eval-card');
  if (!card) return;
  const body    = card.querySelector('.eval-card-body');
  const chevron = card.querySelector('.eval-card-chevron');
  const isOpen  = card.dataset.open === '1';
  body.style.display    = isOpen ? 'none' : '';
  card.dataset.open     = isOpen ? '0' : '1';
  card.classList.toggle('open', !isOpen);
  if (chevron) chevron.style.transform = isOpen ? '' : 'rotate(90deg)';
}

function evalReviewMsg(evalId, itemId, verdict, btn) {
  // Find message in state
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;
  msg.reviews = msg.reviews || {};
  const prevCorr = msg.reviews[itemId]?.correction || '';
  msg.reviews[itemId] = { review: verdict, correction: prevCorr };

  // Collect correction from textarea if visible
  const corrTa = qs(`#corr-${evalId}-${itemId}`);
  if (corrTa) msg.reviews[itemId].correction = corrTa.value.trim();

  // DOM: update just the card
  const card = qs(`#eval-card-${evalId}-${itemId}`);
  if (card) {
    card.querySelectorAll('.eval-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    card.dataset.verdict = verdict;
    card.classList.add('reviewed');
    // Update badge in header
    const badge = card.querySelector('.eval-card-review-badge');
    const labels = {correct:'✓ 正确', wrong:'✗ 错误', partial:'~ 部分'};
    if (badge) {
      badge.textContent  = labels[verdict] || '';
      badge.className    = `eval-card-review-badge eval-badge-${verdict}`;
    } else {
      const row = card.querySelector('.eval-card-row');
      if (row) {
        const b2 = document.createElement('span');
        b2.className   = `eval-card-review-badge eval-badge-${verdict}`;
        b2.textContent = labels[verdict] || '';
        row.appendChild(b2);
      }
    }
    // Show/hide correction textarea
    const corrWrap = card.querySelector('.eval-correction-msg');
    if (corrWrap) corrWrap.style.display = (verdict === 'correct') ? 'none' : '';
  }

  // Update progress bar in eval bubble
  const bubble = qs(`.eval-msg-bubble[data-eval-id="${evalId}"]`);
  if (bubble) {
    const reviewed = Object.values(msg.reviews).filter(r => r.review).length;
    const total    = (msg.items || []).length;
    const prog = bubble.querySelector('.eval-msg-progress');
    if (prog) prog.textContent = `${reviewed} / ${total} 已评审`;
    const applyBtn = bubble.querySelector('.btn-primary');
    if (applyBtn) applyBtn.disabled = (reviewed === 0);
    const selectBtn = bubble.querySelector('.btn-ghost');
    if (selectBtn) {
      const allCorrect = (msg.items||[]).every(i => msg.reviews[i.id]?.review === 'correct');
      selectBtn.textContent = allCorrect ? '取消全选' : '全选正确';
    }
  }

  // Persist
  set({ agentMessages: msgs });
  _saveAgentHistory(state.activeRepoId, msgs);

  // Auto-advance on correct verdict
  if (verdict === 'correct' && card) {
    const allCards = Array.from(document.querySelectorAll(`.eval-msg-bubble[data-eval-id="${evalId}"] .eval-card`));
    const idx = allCards.indexOf(card);
    // collapse current
    const body    = card.querySelector('.eval-card-body');
    const chevron = card.querySelector('.eval-card-chevron');
    if (body) body.style.display = 'none';
    card.dataset.open = '0';
    if (chevron) chevron.style.transform = '';
    // expand next unreviewed
    for (let i = idx + 1; i < allCards.length; i++) {
      if (!allCards[i].dataset.verdict) {
        const nextBody    = allCards[i].querySelector('.eval-card-body');
        const nextChevron = allCards[i].querySelector('.eval-card-chevron');
        if (nextBody) nextBody.style.display = '';
        allCards[i].dataset.open = '1';
        if (nextChevron) nextChevron.style.transform = 'rotate(90deg)';
        allCards[i].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        break;
      }
    }
  }
}

function evalSelectAllMsg(evalId, verdict) {
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;
  msg.reviews = msg.reviews || {};

  const allMarked = (msg.items||[]).every(i => msg.reviews[i.id]?.review === verdict);
  if (allMarked) {
    // Clear all
    (msg.items||[]).forEach(item => { delete msg.reviews[item.id]; });
  } else {
    (msg.items||[]).forEach(item => {
      msg.reviews[item.id] = { review: verdict };
    });
  }

  // Re-render just the eval bubble
  const bubble = qs(`.eval-msg-bubble[data-eval-id="${evalId}"]`);
  if (bubble) {
    const dateStr = msg.createdAt
      ? new Date(msg.createdAt).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
      : '';
    bubble.innerHTML = _evalMsgInnerHtml(msg, dateStr);
  }

  set({ agentMessages: msgs });
  _saveAgentHistory(state.activeRepoId, msgs);
}

/* ── CSV Export / Import ─────────────────────────────────────────────────── */

const _CSV_VERDICT_MAP = { correct: '正确', wrong: '错误', partial: '部分正确' };
const _CSV_VERDICT_RMAP = { '正确': 'correct', '错误': 'wrong', '部分正确': 'partial' };

function _csvEscape(v) {
  const s = String(v == null ? '' : v).replace(/"/g, '""');
  return /[,"\n\r]/.test(s) ? `"${s}"` : s;
}

function evalExportCsv(evalId) {
  const msgs = state.agentMessages || [];
  const msg = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;

  const header = ['序号', '策略', '问题', 'Prism Agent 回答', '来源页面', '评审结果(正确/错误/部分正确)', '补充正确答案(选错误或部分正确时填写)'];
  const rows = (msg.items || []).map((item, i) => {
    const r = (msg.reviews || {})[item.id] || {};
    const verdict = r.review ? (_CSV_VERDICT_MAP[r.review] || '') : '';
    const correction = r.correction || '';
    return [
      String(i + 1).padStart(2, '0'),
      item.strategy || '',
      item.question || '',
      item.answer || '',
      (Array.isArray(item.source_pages) ? item.source_pages.join('; ') : (item.source_pages || item.source || '')),
      verdict,
      correction,
    ].map(_csvEscape).join(',');
  });

  const bom = '\uFEFF'; // UTF-8 BOM for Excel compatibility
  const csv = bom + [header.map(_csvEscape).join(','), ...rows].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `评测集_${evalId}_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function evalImportCsv(evalId, inputEl) {
  const file = inputEl?.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      let text = e.target.result;
      // Strip BOM
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

      const lines = text.split(/\r?\n/).filter(l => l.trim());
      if (lines.length < 2) { alert('CSV 文件为空或格式不正确'); return; }

      // Simple CSV parser that handles quoted fields
      function parseRow(line) {
        const result = [];
        let cur = '', inQ = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (inQ) {
            if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
            else if (ch === '"') { inQ = false; }
            else cur += ch;
          } else {
            if (ch === '"') { inQ = true; }
            else if (ch === ',') { result.push(cur); cur = ''; }
            else cur += ch;
          }
        }
        result.push(cur);
        return result;
      }

      const dataRows = lines.slice(1); // skip header
      const msgs = [...(state.agentMessages || [])];
      const msgIdx = msgs.findIndex(m => m.role === 'eval' && m.evalId === evalId);
      if (msgIdx === -1) { alert('找不到对应评测集'); return; }

      const msg = { ...msgs[msgIdx], reviews: { ...(msgs[msgIdx].reviews || {}) } };
      let updated = 0;

      dataRows.forEach((line) => {
        const cols = parseRow(line);
        // col[0]=序号 col[1]=策略 col[2]=问题 col[3]=回答 col[4]=来源 col[5]=评审结果 col[6]=补充答案
        const seqNo = parseInt(cols[0], 10);
        if (isNaN(seqNo) || seqNo < 1 || seqNo > (msg.items || []).length) return;
        const item = msg.items[seqNo - 1];
        if (!item) return;

        const rawVerdict = (cols[5] || '').trim();
        const verdict = _CSV_VERDICT_RMAP[rawVerdict];
        if (!verdict) return; // skip rows with no verdict

        const correction = (cols[6] || '').trim();
        msg.reviews[item.id] = { review: verdict, correction, ts: Date.now() };
        updated++;
      });

      if (updated === 0) {
        alert('未读取到有效评审数据\n\n请确认"评审结果"列填写了：正确 / 错误 / 部分正确');
        return;
      }

      msgs[msgIdx] = msg;
      set({ agentMessages: msgs });
      _saveAgentHistory(state.activeRepoId, msgs);

      // Re-render the eval bubble
      const bubble = qs(`.eval-msg-bubble[data-eval-id="${evalId}"]`);
      if (bubble) {
        const dateStr = bubble.dataset.dateStr || '';
        bubble.innerHTML = _evalMsgInnerHtml(msg, dateStr);
      }

      // If fullscreen is active, re-render fullscreen cards too
      const fs = qs('#eval-fullscreen');
      if (fs && fs.style.display !== 'none' && fs.dataset.evalId === evalId) {
        evalExpandMsg(evalId);
      }

      // Reset file input so same file can be re-imported
      inputEl.value = '';

      alert(`已导入 ${updated} 条评审结果`);
    } catch (err) {
      console.error('CSV import error', err);
      alert('导入失败，请检查 CSV 格式');
    }
  };
  reader.readAsText(file, 'utf-8');
}

async function evalApplyMsg(evalId) {
  const msgs = state.agentMessages || [];
  const msg  = msgs.find(m => m.role === 'eval' && m.evalId === evalId);
  if (!msg) return;

  const items = msg.items || [];

  // Collect corrections from textareas
  items.forEach(item => {
    const ta = qs(`#corr-${evalId}-${item.id}`);
    if (ta && ta.value.trim()) {
      msg.reviews[item.id] = msg.reviews[item.id] || {};
      msg.reviews[item.id].correction = ta.value.trim();
    }
  });

  const reviews = items
    .filter(item => msg.reviews[item.id]?.review)
    .map(item => ({
      id:         item.id,
      review:     msg.reviews[item.id].review,
      correction: msg.reviews[item.id].correction || null,
    }));

  const total = items.length;
  if (reviews.length < total) {
    showToast(`请完成全部 ${total} 条评审后再提交`, 'warning');
    return;
  }

  msg.status = 'applying';
  set({ agentMessages: msgs });
  _saveAgentHistory(state.activeRepoId, msgs);

  const bubble = qs(`.eval-msg-bubble[data-eval-id="${evalId}"]`);
  const dateStr = msg.createdAt
    ? new Date(msg.createdAt).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
    : '';
  if (bubble) bubble.innerHTML = _evalMsgInnerHtml(msg, dateStr);

  try {
    // 1. Submit reviews
    await evalFetch(
      `${EVAL_API(state.activeRepo)}/${evalId}/review`,
      { method:'POST', body: JSON.stringify({ reviews }) }
    );

    // 2. Start apply + extract job_id from SSE stream
    let jobId  = null;
    let result = null;
    await new Promise((resolve, reject) => {
      const opts = { method:'POST', headers:{'Content-Type':'application/json'} };
      fetch(`${EVAL_API(state.activeRepo)}/${evalId}/apply`, opts).then(resp => {
        if (!resp.ok) { reject(new Error(`HTTP ${resp.status}`)); return; }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const read = () => reader.read().then(({ done, value }) => {
          if (done) { resolve(); return; }
          buf += dec.decode(value, { stream: true });
          const parts = buf.split('\n\n');
          buf = parts.pop();
          for (const part of parts) {
            if (!part.startsWith('data:')) continue;
            try {
              const ev = JSON.parse(part.slice(5).trim());
              if (ev.type === 'job_started') { jobId = ev.job_id; reader.cancel(); resolve(); return; }
              if (ev.type === 'done')        { result = ev.result; reader.cancel(); resolve(); return; }
              if (ev.type === 'error')       { reader.cancel(); reject(new Error(ev.message)); return; }
            } catch (_) {}
          }
          read();
        }).catch(reject);
        read();
      }).catch(reject);
    });

    // 3. Mark eval as applied
    msg.status = 'applied';
    msg.result = result;
    set({ agentMessages: msgs });
    _saveAgentHistory(state.activeRepoId, msgs);
    if (bubble) bubble.innerHTML = _evalMsgInnerHtml(msg, dateStr);
    evalActions._refreshBadge();

    // 4. If a compile job was started, push a card + stream it
    if (jobId) {
      const msgsNow = state.agentMessages;
      const cjIdx   = msgsNow.length;
      msgsNow.push({ role: 'compile_job', jobId, label: `评测写入 · ${items.length} 条`,
                     source: 'eval', status: 'running', synthChips: {}, logLines: [], startedAt: Date.now() });
      set({ agentMessages: msgsNow });
      renderAgentMessages();
      _streamCompileJob(jobId, cjIdx);
    } else {
      if (state.activeRepo) actions.loadPages().catch(() => {});
      showToast('知识已写入', 'success');
    }
  } catch(e) {
    msg.status = 'review';
    set({ agentMessages: msgs });
    if (bubble) bubble.innerHTML = _evalMsgInnerHtml(msg, dateStr);
    showToast('写入失败：' + e.message, 'error');
  }
}

// ─────────────────────────────────────────────────────────────────────────────

function _refreshLintBadge() {
  const badge = qs('#lint-health-badge');
  if (!badge) return;
  const r = state.lintReport;
  if (!r) { badge.style.display = 'none'; return; }
  const score = r.scores?.overall ?? r.health_score;
  const hist  = state.lintHistory || [];
  const cls   = score >= 80 ? 'lhb-good' : score >= 50 ? 'lhb-warn' : 'lhb-bad';
  let arrow = '';
  if (hist.length >= 2) {
    const prev = hist[hist.length - 2]?.score;
    if (prev != null) arrow = score > prev ? ' ↑' : score < prev ? ' ↓' : '';
  }
  badge.textContent = score + '%' + arrow;
  badge.className   = 'lint-health-badge ' + cls;
  badge.style.display = '';
}

// Build sorted issue rows from a completed report
function _lintIssueRows(r) {
  const rows = [];
  const conf = c => c === 'high' ? '高置信' : c === 'med' ? '中置信' : '参考';

  (r.sem_dups || []).forEach(d => rows.push({
    sev: 'high', weight: 5,
    icon: 'copy',
    label: `内容重复：「${d.titles[0]}」≈「${d.titles[1]}」`,
    sub:   `相似度 ${Math.round(d.similarity * 100)}% · ${conf(d.confidence)} · ${d.impact || ''}`,
    actions: [
      { label: '查看', fn: `actions.loadPage('${esc(d.paths[0])}')` },
      { label: '对比', fn: `actions.loadPage('${esc(d.paths[1])}')` },
    ],
  }));
  (r.orphans || []).forEach(p => rows.push({
    sev: 'high', weight: 4,
    icon: 'unlink',
    label: `孤立页面：${p.title}`,
    sub:   `${conf(p.confidence)} · ${p.impact || '无引用指向，知识可发现性低'}`,
    actions: [
      { label: '查看', fn: `actions.loadPage('${esc(p.path)}')` },
      { label: '加入索引', fn: `actions.lintAddToIndex('${esc(p.path)}')` },
    ],
  }));
  (r.broken_links || []).forEach(b => {
    const refs  = b.refs || [b.ref];
    const count = b.count || refs.length;
    const label = count > 1
      ? `断链（×${count}）：「${b.title}」→ ${refs.slice(0,2).map(r=>r.split('|')[0].split('/').pop()).join('、')}${count>2?'…':''}`
      : `断链：「${b.title}」→「${(refs[0]||b.ref).split('|')[0]}」`;
    rows.push({
      sev: 'high', weight: 4,
      icon: 'link-2-off',
      label,
      sub:   `${conf(b.confidence)} · ${b.impact || '引用了不存在的页面'}`,
      actions: [
        { label: '查看源页', fn: `actions.loadPage('${esc(b.path)}')` },
        { label: '生成目标页', fn: `actions.lintCreatePage('${esc(refs[0]||b.ref)}')` },
      ],
    });
  });
  (r.empty_pages || r.thin_pages || r.short_pages || []).forEach(p => rows.push({
    sev: p.confidence === 'high' ? 'high' : 'med', weight: 3,
    icon: 'file-minus',
    label: `内容单薄：${p.title}`,
    sub:   `${conf(p.confidence || 'med')} · ${p.impact || `仅 ${p.chars ?? p.length ?? 0} 字，Agent 引用时无法提供有效信息`}`,
    actions: [
      { label: '查看', fn: `actions.loadPage('${esc(p.path)}')` },
      { label: 'AI扩写', fn: `actions.lintExpandPage('${esc(p.path)}')` },
    ],
  }));
  (r.gaps || []).forEach(g => {
    const refCount = g.refs || 1;
    const refBadge = refCount > 1 ? ` · 被引用 ${refCount} 次` : '';
    rows.push({
      sev:    g.confidence === 'high' ? 'high' : 'med',
      weight: 2 + Math.min(refCount - 1, 2),  // higher-ref concepts float up
      icon:   'file-question',
      label:  `概念缺口：${g.title}${refBadge}`,
      sub:    `${conf(g.confidence || 'low')} · ${g.impact || '被引用但页面不存在'}`,
      actions: [
        { label: '生成页面', fn: `actions.lintCreatePage('${esc(g.title)}')` },
        { label: '忽略',    fn: `actions.lintIgnoreConcept('${esc(g.title)}')` },
      ],
    });
  });
  (r.schema_gaps || []).forEach(g => rows.push({
    sev: 'low', weight: 1,
    icon: 'layers',
    label: `知识覆盖空白：${g.domain}`,
    sub:   `${conf(g.confidence || 'med')} · ${g.impact || '该领域尚无知识页面'}`,
    actions: [
      { label: '生成骨架页', fn: `actions.lintCreatePage('${esc(g.domain)}')` },
    ],
  }));
  rows.sort((a, b) => b.weight - a.weight);
  return rows;
}

// Phase progress bar rendering (used while streaming)
function _lintProgressBar(phase, layer1, layer2) {
  const phases = [
    { id: 'layer1', label: '结构检查' },
    { id: 'layer2', label: '语义分析' },
    { id: 'computing', label: '评分计算' },
  ];
  const doneSet = new Set();
  if (phase === 'layer2' || phase === 'computing' || phase === 'done') doneSet.add('layer1');
  if (phase === 'computing' || phase === 'done') doneSet.add('layer2');
  if (phase === 'done') doneSet.add('computing');
  const activeId = doneSet.has('layer2') ? 'computing' : doneSet.has('layer1') ? 'layer2' : 'layer1';

  const bars = phases.map(p => {
    const done   = doneSet.has(p.id);
    const active = p.id === activeId && phase !== 'done';
    // Count issues found in this phase
    let count = '';
    if (done && p.id === 'layer1' && layer1) {
      const n = (layer1.orphans?.length||0) + (layer1.empty_pages?.length||0) +
                (layer1.broken_links?.length||0) + (layer1.gaps?.length||0);
      count = n > 0 ? ` · ${n}项` : ' · 无问题';
    }
    if (done && p.id === 'layer2' && layer2) {
      const n = (layer2.sem_dups?.length||0) + (layer2.schema_gaps?.length||0);
      count = n > 0 ? ` · ${n}项` : ' · 无问题';
    }
    return `<div class="lint-phase${done?' lp-done':active?' lp-active':''}">
      ${done ? icon('check',10,'class="lp-check"') : active ? '<span class="lp-spinner"></span>' : '<span class="lp-dot"></span>'}
      <span class="lp-label">${p.label}${count}</span>
    </div>`;
  }).join('');
  return `<div class="lint-phases">${bars}</div>`;
}

function renderLintPanel() {
  const panel = qs('#agent-lint-panel');
  if (!panel) return;

  const running = state.lintRunning;
  const phase   = state.lintPhase;
  const r       = state.lintReport;

  // Hide if nothing to show and not running
  if (!running && !r) { panel.style.display = 'none'; return; }
  panel.style.display = 'block';

  // ── Loading / progressive state ─────────────────────────────────
  if (running || (phase && phase !== 'done' && !r)) {
    panel.innerHTML = `
      <div class="lint-header">
        <div class="lint-header-left">
          <div class="lint-spinner-ring"></div>
          <div class="lint-header-info">
            <div class="lint-header-title">正在检查知识库…</div>
            <div class="lint-header-meta">${state.lintReport?.total_pages || ''}${state.lintReport?.total_pages ? ' 个页面' : '加载中'}</div>
          </div>
        </div>
        <div class="lint-header-right">
          <button class="btn btn-ghost btn-xs" onclick="set({lintReport:null,lintRunning:false,lintPhase:null});renderLintPanel()">
            ${icon('x', 11)}
          </button>
        </div>
      </div>
      ${_lintProgressBar(phase, state.lintLayer1, state.lintLayer2)}
      ${_lintPartialIssues(state.lintLayer1)}`;
    lucide.createIcons({ nodes: [panel] });
    return;
  }

  // ── Complete report ──────────────────────────────────────────────
  _refreshLintBadge();

  const scores   = r.scores || { overall: r.health_score, structure: null, richness: null, coverage: null };
  const overall  = scores.overall ?? r.health_score;
  const total    = r.total_pages || 0;
  const rows     = _lintIssueRows(r);
  const dateStr  = r.generated_at
    ? new Date(r.generated_at).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
    : '';

  // Bulk-fixable counts
  const fixableOrphans = (r.orphans || []).length;
  const fixableGaps    = (r.gaps    || []).length;
  const fixableTotal   = fixableOrphans + fixableGaps;

  const scoreColor = overall >= 80 ? 'var(--green)' : overall >= 50 ? 'var(--yellow)' : 'var(--red)';
  const circ = 2 * Math.PI * 18;
  const dash = (overall / 100) * circ;

  // Sub-dimension bars
  const dimBar = (label, val) => {
    if (val == null) return '';
    const col = val >= 80 ? 'var(--green)' : val >= 50 ? 'var(--yellow)' : 'var(--red)';
    return `<div class="lint-dim">
      <span class="lint-dim-label">${label}</span>
      <div class="lint-dim-track"><div class="lint-dim-fill" style="width:${val}%;background:${col}"></div></div>
      <span class="lint-dim-val" style="color:${col}">${val}%</span>
    </div>`;
  };

  // Deep findings section
  const deepFindings  = state.lintDeepFindings || [];
  const deepRunning   = state.lintDeepRunning;
  const deepSummary   = state.lintDeepSummary;
  const sevLabel = { high:'高', med:'中', low:'低' };

  const deepSection = (deepRunning || deepFindings.length || deepSummary) ? `
    <div class="lint-deep-section">
      <div class="lint-deep-header">
        ${deepRunning ? `<span class="lint-spinner-ring lint-spinner-sm"></span>` : `${icon('brain', 12)}`}
        <span>深度分析${deepRunning ? '进行中…' : '结果'}</span>
        ${deepSummary ? `<span class="lint-deep-summary">${_escHtml(deepSummary)}</span>` : ''}
      </div>
      ${deepFindings.map(f => `
        <div class="lint-row lint-sev-${f.severity || 'low'}">
          <div class="lint-row-icon">${icon(f.type === 'accuracy' ? 'alert-triangle' : f.type === 'freshness' ? 'clock' : 'search', 13)}</div>
          <div class="lint-row-body">
            <div class="lint-row-label">${_escHtml(f.title || '')}</div>
            <div class="lint-row-sub" style="white-space:pre-wrap">${_escHtml(f.detail || '')}</div>
          </div>
          ${f.path ? `<div class="lint-row-actions">
            <button class="btn btn-ghost btn-xs lint-act-btn" onclick="actions.loadPage('${esc(f.path)}')" >查看</button>
          </div>` : ''}
        </div>`).join('')}
    </div>` : '';

  panel.innerHTML = `
    <div class="lint-header">
      <div class="lint-header-left">
        <svg class="lint-ring" viewBox="0 0 44 44" width="36" height="36">
          <circle cx="22" cy="22" r="18" fill="none" stroke="var(--border-strong)" stroke-width="4"/>
          <circle cx="22" cy="22" r="18" fill="none" stroke="${scoreColor}" stroke-width="4"
            stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}"
            stroke-linecap="round" transform="rotate(-90 22 22)"/>
          <text x="22" y="26" text-anchor="middle" font-size="11" font-weight="700" fill="${scoreColor}">${overall}</text>
        </svg>
        <div class="lint-header-info">
          <div class="lint-header-title">知识质检报告</div>
          <div class="lint-header-meta">${total} 页面 · ${rows.length ? rows.length + ' 个问题' : '无问题'} · ${dateStr}</div>
        </div>
      </div>
      <div class="lint-header-right">
        ${(r.broken_links||[]).length > 0 ? `
        <button class="btn btn-ghost btn-xs" onclick="actions.lintNormalizeLinks()" title="将标题引用链接转为文件名链接">
          ${icon('link', 11)} 规范化链接
        </button>` : ''}
        <button class="btn btn-ghost btn-xs" onclick="actions.runLintDeep()" title="AI 深度分析"
          ${deepRunning ? 'disabled' : ''}>
          ${icon('brain', 11)} 深度分析
        </button>
        <button class="btn btn-ghost btn-xs" onclick="actions.runLint()" title="重新检查">
          ${icon('refresh-cw', 11)} 重新检查
        </button>
        <button class="btn btn-ghost btn-xs" onclick="set({lintReport:null,lintPhase:null,lintDeepFindings:[],lintDeepSummary:null});renderLintPanel();_refreshLintBadge()">
          ${icon('x', 11)}
        </button>
      </div>
    </div>
    ${scores.structure != null ? `<div class="lint-dims">
      ${dimBar('结构完整', scores.structure)}
      ${dimBar('内容丰富', scores.richness)}
      ${dimBar('知识覆盖', scores.coverage)}
    </div>` : ''}
    ${fixableTotal > 0 ? `
    <div class="lint-bulk-bar">
      <span class="lint-bulk-info">${icon('zap', 12)} 可自动修复 <b>${fixableTotal}</b> 项</span>
      ${fixableOrphans > 0 ? `<button class="btn btn-ghost btn-xs lint-act-btn" onclick="actions.lintBulkFix(['orphans'])">${fixableOrphans} 个孤立页加入索引</button>` : ''}
      ${fixableGaps    > 0 ? `<button class="btn btn-ghost btn-xs lint-act-btn" onclick="actions.lintBulkFix(['gaps'])">${fixableGaps} 个缺口生成骨架页</button>` : ''}
      <button class="btn btn-primary btn-xs lint-bulk-all-btn" onclick="actions.lintBulkFix(['orphans','gaps'])">一键修复全部</button>
    </div>` : ''}
    <div class="lint-issues">
      ${!rows.length
        ? `<div class="lint-all-ok">${icon('check-circle',16,'style="color:var(--green)"')} 知识库状态良好，暂无问题</div>`
        : rows.map(row => `
          <div class="lint-row lint-sev-${row.sev}">
            <div class="lint-row-icon">${icon(row.icon, 13)}</div>
            <div class="lint-row-body">
              <div class="lint-row-label">${_escHtml(row.label)}</div>
              <div class="lint-row-sub">${_escHtml(row.sub)}</div>
            </div>
            <div class="lint-row-actions">
              ${row.actions.map(a =>
                `<button class="btn btn-ghost btn-xs lint-act-btn" onclick="${a.fn}">${_escHtml(a.label)}</button>`
              ).join('')}
            </div>
          </div>`).join('')
      }
    </div>
    ${deepSection}`;
  lucide.createIcons({ nodes: [panel] });
}

// Render partial issues found in layer1 while layer2 is still running
function _lintPartialIssues(layer1) {
  if (!layer1) return '';
  const items = [
    ...(layer1.orphans || []).map(p => ({ icon: 'unlink', text: `孤立页：${p.title}` })),
    ...(layer1.empty_pages || []).map(p => ({ icon: 'file-minus', text: `内容单薄：${p.title}` })),
    ...(layer1.broken_links || []).map(b => ({ icon: 'link-2-off', text: `断链：${b.title} → ${b.ref}` })),
    ...(layer1.gaps || []).map(g => ({ icon: 'file-question', text: `概念缺口：${g.title}${g.refs > 1 ? ` (×${g.refs})` : ''}` })),
  ];
  if (!items.length) return '';
  return `<div class="lint-partial">
    ${items.slice(0, 6).map(i =>
      `<div class="lint-partial-row">${icon(i.icon, 11)} <span>${_escHtml(i.text)}</span></div>`
    ).join('')}
    ${items.length > 6 ? `<div class="lint-partial-more">…还有 ${items.length - 6} 项</div>` : ''}
  </div>`;
}

// ── Global busy check (single-task mode) ─────────────────────────
// Returns true when any normalize or compile task is actively running.
// Used to disable all processing buttons while a job is in progress.
function _isGlobalBusy() {
  // Use effective statuses so interrupted materials don't block other operations
  return (state.materials || []).some(m =>
    _effectiveNS(m) === 'normalizing' || _effectiveCS(m) === 'running'
  );
}

// ── Material sort helpers ─────────────────────────────────────────
function _sortMaterials(mats) {
  const by  = state.matSortBy  || 'time';
  const dir = state.matSortDir || 'desc';
  const copy = [...mats];
  copy.sort((a, b) => {
    let v = 0;
    if (by === 'name') {
      v = (a.name || '').localeCompare(b.name || '', 'zh-CN', { sensitivity: 'base' });
    } else {
      v = (a.modified || 0) - (b.modified || 0);
    }
    return dir === 'asc' ? v : -v;
  });
  return copy;
}

window._matSort = function(by) {
  if (state.matSortBy === by) {
    // toggle direction
    set({ matSortDir: state.matSortDir === 'desc' ? 'asc' : 'desc' });
  } else {
    set({ matSortBy: by, matSortDir: 'desc' });
  }
  renderMaterialsView();
};

function renderMaterialsView() {
  renderInterruptedBanner();
  renderPipelineRaw();
  renderPipelineProcessed();
  renderWorkbench();
}

// ─────────────────────────────────────────────────────────────────────
// Interrupted-status helpers
// When the backend cancel hasn't been processed yet (LLM mid-flight),
// the material still shows 'normalizing' / 'running'.
// These helpers look at state.interruptedJobs and override the displayed
// status so the user sees "已中断" instead of a forever-spinning state.
// ─────────────────────────────────────────────────────────────────────

function _hasInterruptedNormalize(matPath) {
  return (state.interruptedJobs || []).some(j =>
    j.type === 'normalize' &&
    (j.params?.material === matPath || j.material === matPath)
  );
}

function _hasInterruptedCompile(matPath) {
  return (state.interruptedJobs || []).some(j =>
    j.type !== 'normalize' &&
    (j.params?.material === matPath || j.material === matPath)
  );
}

/** Returns the effective normalize status, overriding 'normalizing' → 'interrupted' when needed. */
function _effectiveNS(m) {
  const raw = m.normalize_status || 'unprocessed';
  if (raw === 'normalizing' && _hasInterruptedNormalize(m.path)) return 'interrupted';
  return raw;
}

/** Returns the effective compile status, overriding 'running' → 'interrupted' when needed. */
function _effectiveCS(m) {
  const raw = m.compile_status || 'uncompiled';
  if (raw === 'running' && _hasInterruptedCompile(m.path)) return 'interrupted';
  return raw;
}

// ─────────────────────────────────────────────────────────────────────
// COLUMN 1 : RAW
// ─────────────────────────────────────────────────────────────────────

const _NS_MAP = {
  unprocessed:   ['●', 'ns-unprocessed', '未处理'],
  normalizing:   ['◐', 'ns-normalizing', '标准化中…'],
  interrupted:   ['⚡', 'ns-interrupted', '已中断'],
  normalized:    ['✓', 'ns-normalized',  '已解析'],
  review_needed: ['✓', 'ns-normalized',   '已解析'],
  approved:      ['✓', 'ns-approved',    '已标注'],
  error:         ['✗', 'ns-error',       '失败'],
};

function renderPipelineRaw() {
  const listEl   = qs('#pipe-raw-list');
  const footerEl = qs('#pipe-raw-footer');
  const sortBarEl = qs('#pipe-raw-sort-bar');
  if (!listEl) return;

  const mats = state.materials || [];
  const sel  = state.selectedMaterial;

  // Sort bar (no select-all checkbox in single-task mode)
  if (sortBarEl && mats.length) {
    const by  = state.matSortBy  || 'time';
    const dir = state.matSortDir || 'desc';
    const dirIcon = dir === 'desc' ? '↓' : '↑';
    sortBarEl.innerHTML = `
      <span class="psb-label">排序</span>
      <button class="psb-btn ${by==='time'?'psb-active':''}" onclick="_matSort('time')">
        时间${by==='time' ? ` <span class="psb-dir">${dirIcon}</span>` : ''}
      </button>
      <button class="psb-btn ${by==='name'?'psb-active':''}" onclick="_matSort('name')">
        名称${by==='name' ? ` <span class="psb-dir">${dirIcon}</span>` : ''}
      </button>`;
  } else if (sortBarEl) {
    sortBarEl.innerHTML = '';
  }

  if (!mats.length) {
    listEl.innerHTML = `<div style="padding:24px 14px;text-align:center;font-size:12px;color:var(--text-2)">
      ${icon('inbox',24)}<br>暂无素材<br><span style="font-size:10px">上传文件到此处</span></div>`;
    if (footerEl) footerEl.innerHTML = '';
    lucide.createIcons({ nodes:[listEl] });
    return;
  }

  const sortedMats = _sortMaterials(mats);
  const busy = _isGlobalBusy();

  listEl.innerHTML = sortedMats.map(m => {
    const ns      = _effectiveNS(m);   // overrides 'normalizing'→'interrupted' when needed
    const [dot, cls, label] = _NS_MAP[ns] || _NS_MAP.unprocessed;
    const ft      = _fileTypeInfo(m.name);
    const isNorming     = ns === 'normalizing';
    const isInterrupted = ns === 'interrupted';
    const isNormed      = ['normalized','approved'].includes(ns);
    const isSel         = sel === m.path;

    const normBtn = (!isNormed && !isNorming)
      ? `<button class="btn btn-ghost btn-xs"
           title="${busy ? '有任务正在处理中' : isInterrupted ? '重新解析' : ns==='error' ? '重试标准化' : '标准化'}"
           ${busy ? 'disabled' : ''}
           onclick="event.stopPropagation(); actions.normalizeMaterial('${esc(m.path)}')">
           ${icon(isInterrupted ? 'refresh-cw' : 'layers', 10)}
         </button>` : '';

    const reNormBtn = isNormed
      ? `<button class="btn btn-ghost btn-xs" title="${busy?'有任务正在处理中':'重新标准化'}"
           ${busy ? 'disabled' : ''}
           onclick="event.stopPropagation(); actions.normalizeMaterial('${esc(m.path)}')">
           ${icon('refresh-cw',10)}
         </button>` : '';

    const delBtn = `<button class="btn btn-ghost btn-xs" title="${busy?'有任务正在处理中':'删除'}"
      ${busy ? 'disabled' : ''}
      onclick="event.stopPropagation(); actions.deleteMaterial('${esc(m.path)}','${esc(m.name)}')">
      ${icon('trash-2',10)}</button>`;

    const spinnerHtml = isNorming ? '<span class="spinner-xs"></span>' : '';

    return `
      <div class="raw-row ${isSel?'raw-selected':''}" data-path="${esc(m.path)}"
           onclick="actions.selectRawMaterial('${esc(m.path)}')">
        <div class="raw-row-ficon ${ft.color}">${icon(ft.icon,14)}</div>
        <div class="raw-row-body">
          <div class="raw-row-name" title="${esc(m.name)}">${esc(m.name)}</div>
          <div class="raw-row-meta" style="position:relative">${fmtSize(m.size)} · ${_renderTierBadge(m)}</div>
          <div class="raw-row-status">
            ${spinnerHtml}
            <span class="${cls}">${dot} ${label}</span>
          </div>
        </div>
        <div class="raw-row-actions">${normBtn}${reNormBtn}${delBtn}</div>
      </div>`;
  }).join('');

  // Footer: normalize-all button, disabled when busy
  if (footerEl) {
    const nPend = sortedMats.filter(m => !['normalized','approved','normalizing','review_needed'].includes(m.normalize_status||'')).length;
    if (nPend > 0) {
      footerEl.innerHTML = busy
        ? `<span style="font-size:11px;color:var(--text-2)">${icon('loader',11)} 任务处理中，请等待完成</span>`
        : `<button class="btn btn-sm btn-secondary" style="flex:1" onclick="_msb_normalize_all(this)">
             ${icon('layers',11)} 标准化全部未处理 (${nPend})
           </button>`;
    } else {
      footerEl.innerHTML = `<span style="font-size:11px;color:var(--text-2)">所有素材已标准化</span>`;
    }
  }

  lucide.createIcons({ nodes:[listEl, footerEl].filter(Boolean) });
}


// ─────────────────────────────────────────────────────────────────────
// COLUMN 2 : PROCESSED
// ─────────────────────────────────────────────────────────────────────

function renderPipelineProcessed() {
  const listEl   = qs('#pipe-processed-list');
  const footerEl = qs('#pipe-processed-footer');
  const actEl    = qs('#pipe-processed-actions');
  if (!listEl) return;

  const matsRaw = (state.materials || []).filter(m =>
    ['normalized','approved','review_needed'].includes(m.normalize_status||'') ||
    ['done','running','error'].includes(m.compile_status||'')
  );
  // Mirror the same sort as the RAW column for visual linkage
  const mats = _sortMaterials(matsRaw);

  const selProc = state.selectedProcessed;

  // Actions area: no multi-select in single-task mode
  if (actEl) actEl.innerHTML = '';

  if (!mats.length) {
    listEl.innerHTML = `<div style="padding:24px 14px;text-align:center;font-size:12px;color:var(--text-2)">
      ${icon('layers',24)}<br>暂无已解析文件<br><span style="font-size:10px">先在左侧完成标准化</span></div>`;
    if (footerEl) footerEl.innerHTML = '';
    lucide.createIcons({ nodes:[listEl] });
    return;
  }

  listEl.innerHTML = mats.map(m => {
    const cs     = _effectiveCS(m);   // overrides 'running'→'interrupted' when needed
    const ns     = _effectiveNS(m);
    const stats  = m.processed_stats || {};
    const isSel  = selProc === m.path;
    const isRun  = cs === 'running';

    // Compile status badge
    const csBadge = {
      uncompiled:  `<span style="color:var(--text-2);font-size:10px">○ 待编译</span>`,
      running:     `<span style="color:var(--accent);font-size:10px">${icon('loader',9)} 编译中…</span>`,
      interrupted: `<span style="color:#fbbf24;font-size:10px">⚡ 已中断</span>`,
      done:        `<span style="color:#4ade80;font-size:10px">✓ ${m.pages_count||0}页</span>`,
      error:       `<span style="color:#f87171;font-size:10px">✗ 失败</span>`,
    }[cs] || '';

    const reviewBadge = '';

    const statsStr = [
      stats.chars ? `${(stats.chars/1000).toFixed(1)}k字` : '',
      stats.headings ? `${stats.headings}标题` : '',
      stats.tables  ? `${stats.tables}表格` : '',
    ].filter(Boolean).join(' · ');

    // Page chips — first 3 visible, rest revealed on "+N" click
    const allPages = m.pages_generated || [];
    const CHIP_LIMIT = 3;
    const visChips = allPages.slice(0, CHIP_LIMIT).map(p => {
      const name = p.replace('pages/', '').replace('.md', '');
      return `<span class="proc-page-chip" onclick="event.stopPropagation();actions.openPage('${esc(p)}')" title="${esc(name)}">${esc(name)}</span>`;
    }).join('');
    const hiddenChips = allPages.slice(CHIP_LIMIT).map(p => {
      const name = p.replace('pages/', '').replace('.md', '');
      return `<span class="proc-page-chip proc-chip-hidden" onclick="event.stopPropagation();actions.openPage('${esc(p)}')" title="${esc(name)}">${esc(name)}</span>`;
    }).join('');
    const moreChips = allPages.length > CHIP_LIMIT
      ? `<span class="proc-page-chip proc-chip-more"
              onclick="event.stopPropagation();this.style.display='none';this.parentElement.querySelectorAll('.proc-chip-hidden').forEach(el=>el.classList.remove('proc-chip-hidden'))">
           +${allPages.length - CHIP_LIMIT}
         </span>` : '';

    return `
      <div class="proc-row ${isSel?'proc-selected':''} proc-cs-${cs}"
           onclick="actions.selectProcessedMaterial('${esc(m.path)}')">
        <div class="proc-row-content">
          <div class="proc-row-header">
            <span style="color:var(--text-2);font-size:11px">${icon('file-text',11)}</span>
            <span class="proc-row-name" title="${esc(m.name)}">${esc(m.name)}</span>
            ${reviewBadge}
            ${csBadge}
          </div>
          ${statsStr ? `<div class="proc-row-stats">${statsStr}</div>` : ''}
          ${visChips || hiddenChips ? `<div class="proc-row-pages">${visChips}${hiddenChips}${moreChips}</div>` : ''}
        </div>
      </div>`;
  }).join('');

  // Footer: hint only — compile is single-file via workbench
  if (footerEl) {
    const busy = _isGlobalBusy();
    const nReady = mats.filter(m => ['normalized','approved'].includes(m.normalize_status||'') && m.compile_status !== 'running').length;
    if (busy) {
      footerEl.innerHTML = `<span style="font-size:11px;color:var(--text-2)">${icon('loader',11)} 任务处理中，请等待完成</span>`;
    } else if (nReady > 0) {
      footerEl.innerHTML = `<span style="font-size:11px;color:var(--text-2)">点击文件 → 右侧工作台编译</span>`;
    } else {
      footerEl.innerHTML = `<span style="font-size:11px;color:var(--text-2)">无待编译文件</span>`;
    }
  }

  lucide.createIcons({ nodes:[listEl, footerEl].filter(Boolean) });
}


// ─────────────────────────────────────────────────────────────────────
// COLUMN 3 : WORKBENCH (5 modes)
// ─────────────────────────────────────────────────────────────────────

function renderWorkbench() {
  const body = qs('#workbench-body');
  const titleEl = qs('#workbench-title');
  if (!body) return;

  // Determine mode
  const selProc = state.selectedProcessed;
  const selRaw  = state.selectedMaterial;

  if (selProc) {
    const m = (state.materials||[]).find(x => x.path === selProc);
    if (!m) { _wbOverview(body, titleEl); return; }

    const cs     = _effectiveCS(m);   // overrides 'running'→'interrupted' when needed
    const jobObj = (state.jobs||[]).find(j => j.id === m.compile_job_id);

    if (cs === 'running') {
      // If the job record already shows a terminal state, treat it as such
      if (jobObj && ['interrupted','cancelled','error'].includes(jobObj.status)) {
        _wbProcessedEditor(body, titleEl, m);
      } else {
        _wbCompileProgress(body, titleEl, m);
        // Auto-reconnect SSE if no stream is currently active for this job
        if (m.compile_job_id && !_activeStreams.has(m.compile_job_id)) {
          actions._streamJob(m.compile_job_id, 'compile', m.path);
        }
      }
    } else if (cs === 'done' && state.wbShowResult) {
      _wbCompileResult(body, titleEl, m);
    } else {
      _wbProcessedEditor(body, titleEl, m);
    }
  } else if (selRaw) {
    const m = (state.materials||[]).find(x => x.path === selRaw);
    if (m) { _wbRawInfo(body, titleEl, m); return; }
    _wbOverview(body, titleEl);
  } else {
    _wbOverview(body, titleEl);
  }
}

// ── Mode A: Overview ───────────────────────────────────────────────
function _wbOverview(body, titleEl) {
  if (titleEl) titleEl.innerHTML = `${icon('monitor',13)} 工作台`;
  const mats  = state.materials || [];
  const nAll  = mats.length;
  const nNorm = mats.filter(m => ['normalized','approved'].includes(m.normalize_status||'')).length;
  const nDone = mats.filter(m => m.compile_status === 'done').length;
  const nPages= mats.reduce((s,m) => s+(m.pages_count||0), 0);
  body.innerHTML = `
    <div class="workbench-body">
      <div style="font-size:12px;color:var(--text-2);margin-bottom:4px">知识库整体状态</div>
      <div class="wb-overview">
        <div class="wb-stat-card"><div class="wb-stat-num">${nAll}</div><div class="wb-stat-label">原始素材</div></div>
        <div class="wb-stat-card"><div class="wb-stat-num">${nNorm}</div><div class="wb-stat-label">已标准化</div></div>
        <div class="wb-stat-card"><div class="wb-stat-num">${nDone}</div><div class="wb-stat-label">已编译</div></div>
        <div class="wb-stat-card"><div class="wb-stat-num">${nPages}</div><div class="wb-stat-label">Wiki 页面</div></div>
      </div>
      <div style="margin-top:16px;font-size:11px;color:var(--text-2)">
        ${icon('info',11)} 点击左侧列表中的文件查看详情和操作
      </div>
    </div>`;
  lucide.createIcons({ nodes:[body] });
}

// ── Mode B: Raw file info ──────────────────────────────────────────
function _wbRawInfo(body, titleEl, m) {
  if (titleEl) titleEl.innerHTML = `${icon('file',13)} ${esc(m.name)}`;
  const ft = _fileTypeInfo(m.name);
  const ns             = _effectiveNS(m);   // may be 'interrupted' even if server says 'normalizing'
  const isNormed       = ['normalized','approved'].includes(ns);
  const isNorming      = ns === 'normalizing';
  const isInterrupted  = ns === 'interrupted';
  const nbActive       = state.normalizePanel?.matPath === m.path;

  // ── If normalize panel is active, render it (3-layer log panel) ──
  // Also activate the panel when a normalize job is running but panel was lost (page refresh)
  if (isNorming && !nbActive) {
    const stalNormJob = (state.jobs || []).find(j =>
      ['running', 'pending'].includes(j.status) &&
      j.type === 'normalize' &&
      (j.params?.material === m.path || j.material === m.path)
    );
    if (stalNormJob) {
      // Re-initialise the panel and reconnect SSE so the user sees live progress
      set({
        normalizePanel: {
          matPath: m.path, jobId: stalNormJob.id, phase: 'starting',
          tier: null, metaHint: null, total: 0,
          pages: {}, logs: [], chars: 0, startTs: Date.now(),
        },
        selectedMaterial: m.path,
      });
      if (!_activeStreams.has(stalNormJob.id)) {
        actions._streamJob(stalNormJob.id, 'normalize', m.path);
      }
      renderWorkbench();   // re-render to pick up new state.normalizePanel
      return;
    }
  }

  if (nbActive || isNorming) {
    body.innerHTML = `
      <div class="workbench-body" style="display:flex;flex-direction:column;height:100%;gap:0;padding:0">
        <div class="wb-file-info wb-file-info-compact">
          <div class="wb-info-row">
            <span class="wb-info-label">文件名</span>
            <span title="${esc(m.name)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.name)}</span>
          </div>
        </div>
        <div class="nb-panel" id="nb-panel" style="flex:1;min-height:0">
          <div id="nb-running-header">
            <div class="nb-header-row">
              <div id="nb-tier" class="nb-tier-area">
                <span class="nb-tier-spin"></span> 正在分析文件类型…
              </div>
              <span id="nb-elapsed" class="nb-elapsed">00:00</span>
            </div>
            <div class="nb-progress-row">
              <div class="nb-progress-bar">
                <div class="nb-progress-fill" id="nb-fill" style="width:0%"></div>
              </div>
              <span class="nb-pct" id="nb-pct">0%</span>
            </div>
            <div class="nb-status-msg" id="nb-status-msg">正在提交任务…</div>
          </div>
          <div class="nb-page-grid-wrap" id="nb-page-grid-wrap" style="display:none">
            <div class="nb-page-grid-label">页面解析进度</div>
            <div class="nb-page-grid" id="nb-page-grid"></div>
          </div>
          <div class="nb-log-header">
            <span>${icon('terminal',11)} 解析日志</span>
          </div>
          <div class="nb-log-stream wl-stream" id="nb-log-stream">
            <div class="wl-row" style="opacity:0.4">
              <span class="wl-icon">·</span>
              <span class="wl-text">等待解析开始…</span>
            </div>
          </div>
        </div>
      </div>`;
    lucide.createIcons({ nodes:[body] });
    // If job is already running and we have stored events, replay them
    const p = state.normalizePanel;
    if (p) {
      if (p.tier) _nbUpdateHeader({ tier: p.tier, meta_hint: p.metaHint,
        total: p.total, direct_pages: p.directPages||0, llm_pages: p.llmPages||0, image_pages: p.imagPages||0 });
      if (p.total > 1) { _nbInitPageGrid(p.total); Object.entries(p.pages).forEach(([pg, info]) => _nbSetPageChip(Number(pg), info.status, info.mode)); }
      const done = Object.values(p.pages).filter(x=>x.status==='done'||x.status==='error').length;
      if (done > 0) _nbUpdateProgress(done, p.total || 1);
      if (p.phase === 'done') _nbRenderDoneHeader();
    }
    return;
  }

  // ── Standard file info ───────────────────────────────────────────
  body.innerHTML = `
    <div class="workbench-body">
      <div class="wb-file-info">
        <div class="wb-info-row"><span class="wb-info-label">文件名</span><span>${esc(m.name)}</span></div>
        <div class="wb-info-row"><span class="wb-info-label">大小</span><span>${fmtSize(m.size)}</span></div>
        <div class="wb-info-row" style="position:relative"><span class="wb-info-label">类型</span><span style="display:flex;align-items:center;gap:4px">${_renderTierBadge(m)} · ${m.name.split('.').pop().toUpperCase()}</span></div>
        <div class="wb-info-row"><span class="wb-info-label">上传时间</span><span>${new Date(m.modified*1000).toLocaleDateString()}</span></div>
        <div class="wb-info-row"><span class="wb-info-label">标准化状态</span>
          <span class="${(_NS_MAP[ns]||_NS_MAP.unprocessed)[1]}">${(_NS_MAP[ns]||_NS_MAP.unprocessed)[2]}</span>
        </div>
      </div>
      ${isNormed
        ? `<div style="font-size:12px;color:var(--text-2);padding:8px 0">
             已标准化，点击左侧 PROCESSED 列中的对应文件进行编译操作
           </div>`
        : isInterrupted
          ? `<div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">
               <div style="font-size:12px;color:#fbbf24;display:flex;align-items:center;gap:6px">
                 ${icon('zap-off',13)} 上次解析被中断，可重新开始
               </div>
               <button class="btn btn-primary" onclick="actions.normalizeMaterial('${esc(m.path)}')">
                 ${icon('refresh-cw',12)} 重新解析
               </button>
             </div>`
          : (() => {
              const busy = _isGlobalBusy();
              return `<div style="margin-top:8px">
                <button class="btn btn-primary" ${busy?'disabled title="有任务正在处理中"':''}
                  onclick="actions.normalizeMaterial('${esc(m.path)}')">
                  ${icon('layers',12)} 开始标准化
                </button>
                ${busy ? `<span style="font-size:11px;color:var(--text-2);margin-left:8px">${icon('loader',11)} 处理中，请等待</span>` : ''}
              </div>`;
            })()}
    </div>`;
  lucide.createIcons({ nodes:[body] });
}

// ── Mode C: Processed editor + compile actions ─────────────────────
function _wbProcessedEditor(body, titleEl, m) {
  if (titleEl) titleEl.innerHTML = `${icon('layers',13)} ${esc(m.name)}`;
  const stats  = m.processed_stats || {};
  const ns     = m.normalize_status || '';
  const cs     = m.compile_status   || 'uncompiled';
  const canCompile = ['normalized','approved'].includes(ns);

  const statsHtml = [
    stats.chars    ? `${(stats.chars/1000).toFixed(1)}k 字符` : '',
    stats.headings ? `${stats.headings} 标题` : '',
    stats.tables   ? `${stats.tables} 表格` : '',
  ].filter(Boolean).join(' · ');

  const reviewNotice = '';

  // Route plan display
  let routeHtml = '';
  if (state.routeLoading) {
    routeHtml = `<div class="wb-section" style="margin-top:8px">
      <div class="wb-section-hdr"><span class="wb-section-title">${icon('git-branch',11)} 路由分析中…</span></div>
      <div style="padding:14px;font-size:12px;color:var(--text-2)">${icon('loader',14)} 正在分析最佳编译路径…</div>
    </div>`;
  } else if (state.routePlan) {
    const plan = state.routePlan;
    const updateItems = (plan.update||[]).map(p =>
      `<li class="wb-result-item"><span class="tag-update">${icon('edit-2',10)}</span>
       <span class="wb-result-path" onclick="actions.openPage('pages/${esc(p.path||p)}.md')">${esc(p.title||p.path||p)}</span>
       <span style="font-size:10px;color:var(--text-2)">${esc(p.path||p)}</span></li>`).join('');
    const createItems = (plan.create||[]).map(c =>
      `<li class="wb-result-item"><span class="tag-new">${icon('plus',10)}</span>
       <span class="wb-result-path">${esc(c.title||c.path||c)}</span>
       <span style="font-size:10px;color:var(--text-2)">${esc(c.path||c)}</span></li>`).join('');
    routeHtml = `<div class="wb-section" style="margin-top:8px">
      <div class="wb-section-hdr">
        <span class="wb-section-title">${icon('git-branch',11)} 编译路由预览</span>
        <div class="wb-section-acts">
          <button class="btn btn-xs btn-ghost" onclick="state.routePlan=null;state.routeLoading=false;renderMaterialsView()">清除</button>
        </div>
      </div>
      ${plan.reasoning ? `<div style="padding:6px 12px;font-size:11px;color:var(--text-2);font-style:italic">${esc(plan.reasoning)}</div>` : ''}
      <ul class="wb-result-list">${updateItems}${createItems}</ul>
      <div class="wb-section-footer">
        <button class="btn btn-sm btn-primary" onclick="actions.confirmCompile('${esc(m.path)}')">
          ${icon('zap',11)} 直接编译（跳过路由）
        </button>
      </div>
    </div>`;
  }

  const lastCompile = m.compile_time
    ? `<span style="color:var(--text-2);font-size:10px">上次编译：${new Date(m.compile_time*1000||m.compile_time).toLocaleDateString()}</span>`
    : '';

  const canCompileNow = ['normalized','approved','review_needed'].includes(ns);
  const editorInner = state.processedContent !== null
    ? `<textarea id="processed-editor-ta" class="processed-editor"
        oninput="state.processedEdited=true;state.processedContent=this.value;qs('#wb-save-btn') || renderWorkbench()"
        placeholder="标准化后的 Markdown 内容">${esc(state.processedContent)}</textarea>`
    : `<div style="display:flex;align-items:center;gap:8px;padding:20px 14px;font-size:12px;color:var(--text-2)">
        ${icon('loader',14)} 加载标准化内容…
       </div>`;

  body.innerHTML = `
    <div class="workbench-body">
      ${reviewNotice}
      <div class="wb-section wb-section-grow">
        <div class="wb-section-hdr">
          <span class="wb-section-title">${icon('file-text',11)} 标准化内容</span>
          <div class="wb-section-acts">
            ${statsHtml ? `<span style="font-size:10px;color:var(--text-2)">${statsHtml}</span>` : ''}
            ${state.processedEdited ? `<button class="btn btn-xs btn-primary" id="wb-save-btn" onclick="actions.saveProcessedEdit('${esc(m.path)}')">保存</button>` : ''}
          </div>
        </div>
        ${editorInner}
      </div>
      ${routeHtml}
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        ${lastCompile}
        <span style="flex:1"></span>
        ${(() => {
          const busy = _isGlobalBusy();
          if (busy) return `<button class="btn btn-sm btn-secondary" disabled title="有任务正在处理中">${icon('zap',11)} 编译</button>`;
          if (canCompileNow) return `
            <button class="btn btn-ghost btn-sm" onclick="actions.showRoutePreview('${esc(m.path)}')">
              ${icon('git-branch',11)} 路由预览
            </button>
            <button class="btn btn-sm btn-primary" onclick="actions.compileFile('${esc(m.path)}')">${icon('zap',11)} 编译</button>`;
          return `<button class="btn btn-sm btn-secondary" disabled title="请先完成标准化">${icon('zap',11)} 编译</button>`;
        })()}
      </div>
    </div>`;
  lucide.createIcons({ nodes:[body] });
}

// ── Mode D: Compile progress ──────────────────────────────────────
const _WB_STEPS = ['读取内容','路由分析','知识合成','页面写入','图谱更新'];
function _phaseIdxFromProgress(p) {
  if (p >= 0.92) return 4;
  if (p >= 0.80) return 3;
  if (p >= 0.45) return 2;
  if (p >= 0.30) return 1;
  return 0;
}

function _wbCompileProgress(body, titleEl, m) {
  if (titleEl) titleEl.innerHTML = `${icon('zap',13)} 编译中 · ${esc(m.name)}`;

  const job      = (state.jobs||[]).find(j => j.id === m.compile_job_id);
  const progress = job?.progress || 0;
  const activeIdx = _phaseIdxFromProgress(progress);
  const jobId    = m.compile_job_id;

  // ── Stage bar pills ──────────────────────────────────────────────
  const pills = _WB_STEPS.map((label, i) => {
    const status = i < activeIdx ? 'done' : i === activeIdx ? 'active' : '';
    const dotContent = i < activeIdx ? '✓' : '';
    return `<div class="wb-stage-pill ${status}">
      <div class="wb-stage-dot ${status}">${dotContent}</div>
      <span class="wb-stage-name">${label}</span>
    </div>`;
  }).join('');

  // ── Replay existing log events ────────────────────────────────────
  const events = (state.liveEvents && state.liveEvents[jobId]) || [];
  const logRows = _renderLogEvents(events);

  const pct = Math.round(progress * 100);

  body.innerHTML = `
    <div class="wb-compile-wrap">
      <div class="wb-stage-bar">${pills}</div>
      <div class="wb-log-stream" id="wb-log-stream">
        ${logRows || '<div class="wl-row"><span class="wl-ts"></span><span class="wl-text" style="opacity:0.4">等待日志输出…</span></div>'}
      </div>
      <div id="wb-scroll-btn" class="wb-scroll-btn" style="display:none" onclick="_wbScrollToBottom()">
        ↓ 新日志
      </div>
      <div class="wb-compile-bottom">
        <div class="wb-compile-bar-wrap">
          <div class="wb-compile-bar-fill" id="wb-bar-fill" style="width:${pct}%"></div>
        </div>
        <span class="wb-compile-pct" id="wb-bar-pct">${pct}%</span>
        <span class="wb-compile-time" id="wb-elapsed-time">0.0s</span>
      </div>
    </div>`;

  // Init elapsed timer
  _wbStartElapsedTimer(jobId);

  // Smart scroll: track if user scrolled up
  const logEl = qs('#wb-log-stream');
  if (logEl) {
    logEl.scrollTop = logEl.scrollHeight;
    logEl.addEventListener('scroll', _wbOnLogScroll);
  }
  lucide.createIcons({ nodes: [body] });
}

/** Convert a structured stage name to a human label */
function _stageLabel(stage) {
  if (!stage) return '';
  if (stage === 'route') return '路由分析';
  if (stage.startsWith('synthesize:')) return `合成: ${stage.slice(11)}`;
  return stage;
}

/** Render stored liveEvents array into HTML rows */
function _renderLogEvents(events) {
  if (!events || !events.length) return '';
  const t0 = events[0]._ts || 0;
  return events.map(ev => _renderOneEvent(ev, t0)).filter(Boolean).join('');
}

function _renderOneEvent(ev, t0) {
  const ts = ev._ts ? `+${((ev._ts - t0) / 1000).toFixed(1)}s` : '';
  if (ev.type === 'log') {
    const msg = ev.message || '';
    const cls = msg.includes('✅') || msg.includes('✓') ? 'success'
              : msg.includes('❌') || msg.includes('失败') ? 'error'
              : (msg.includes('路由') || msg.includes('合成') || msg.includes('LLM')) ? 'accent' : '';
    const ic  = cls === 'success' ? '✓' : cls === 'error' ? '✗' : '·';
    return `<div class="wl-row ${cls}">
      <span class="wl-ts">${ts}</span>
      <span class="wl-icon">${ic}</span>
      <span class="wl-text">${esc(msg)}</span>
    </div>`;
  }
  if (ev.type === 'llm_prompt') {
    const label = _stageLabel(ev.stage);
    return `<div class="wl-llm-block" id="llm-block-${esc(ev.stage)}">
      <div class="wl-llm-header" onclick="this.parentElement.classList.toggle('expanded')">
        <span class="wl-llm-chevron">▶</span>
        <span>→ LLM · ${label}</span>
        <span style="opacity:0.5;margin-left:auto;font-size:10px">${ev.chars} 字符</span>
        <span style="opacity:0.5;font-size:10px;margin-left:8px">${ts}</span>
      </div>
      <div class="wl-llm-output wl-llm-cursor" id="llm-out-${esc(ev.stage)}"></div>
    </div>`;
  }
  if (ev.type === 'llm_done') {
    return `<div class="wl-row accent">
      <span class="wl-ts">${ts}</span>
      <span class="wl-icon">←</span>
      <span class="wl-text">LLM · ${_stageLabel(ev.stage)} 完成${ev.error ? ' ❌ ' + esc(ev.error) : ` · ${ev.chars||0} 字符`}</span>
    </div>`;
  }
  return '';  // llm_token handled via DOM directly
}

// ── Scroll helpers ────────────────────────────────────────────────
let _wbAutoScroll = true;
function _wbOnLogScroll() {
  const el = qs('#wb-log-stream');
  if (!el) return;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  _wbAutoScroll = atBottom;
  const btn = qs('#wb-scroll-btn');
  if (btn) btn.style.display = atBottom ? 'none' : '';
}
window._wbScrollToBottom = function() {
  const el = qs('#wb-log-stream');
  if (el) { el.scrollTop = el.scrollHeight; _wbAutoScroll = true; }
  const btn = qs('#wb-scroll-btn');
  if (btn) btn.style.display = 'none';
};

// ── Elapsed time timer ────────────────────────────────────────────
let _wbElapsedInterval = null;
function _wbStartElapsedTimer(jobId) {
  clearInterval(_wbElapsedInterval);
  const t0 = Date.now();
  _wbElapsedInterval = setInterval(() => {
    const el = qs('#wb-elapsed-time');
    if (!el) { clearInterval(_wbElapsedInterval); return; }
    const job = (state.jobs||[]).find(j => j.id === jobId);
    if (job && job.status !== 'running') { clearInterval(_wbElapsedInterval); return; }
    el.textContent = ((Date.now() - t0) / 1000).toFixed(1) + 's';
  }, 200);
}

// ── Mode E: Compile result ────────────────────────────────────────
function _wbCompileResult(body, titleEl, m) {
  if (titleEl) titleEl.innerHTML = `${icon('check-circle',13)} 编译完成 · ${esc(m.name)}`;
  const pages = m.pages_generated || [];
  const items = pages.map(p => {
    const rel = p.replace('pages/','').replace('.md','');
    return `<li class="wb-result-item">
      <span class="tag-new">${icon('file-text',11)}</span>
      <span class="wb-result-path" onclick="actions.openPage('${esc(p)}')">${esc(rel)}</span>
    </li>`;
  }).join('');

  body.innerHTML = `
    <div class="workbench-body">
      <div style="font-size:13px;font-weight:600;color:#4ade80;margin-bottom:8px">
        ✅ 编译完成：${pages.length} 个页面
      </div>
      <div class="wb-section">
        <div class="wb-section-hdr"><span class="wb-section-title">${icon('file-text',11)} 生成/更新的页面</span></div>
        <ul class="wb-result-list">${items || '<li class="wb-result-item" style="color:var(--text-2)">（无生成页面）</li>'}</ul>
      </div>
      <div style="display:flex;gap:8px;margin-top:8px">
        <button class="btn btn-ghost btn-sm" onclick="state.wbShowResult=false;renderWorkbench()">← 返回编辑</button>
        <button class="btn btn-primary btn-sm" ${_isGlobalBusy()?'disabled title="有任务正在处理中"':''}
          onclick="actions.compileFile('${esc(m.path)}')">
          ${icon('refresh-cw',11)} 重新编译
        </button>
      </div>
    </div>`;
  lucide.createIcons({ nodes:[body] });
}


// ── Compile pipeline phases (5 steps matching backend progress) ────

const _PHASES = ['文件分析', '文本提取', 'LLM 理解', '页面写入', '图谱更新'];
const _PHASE_ICONS = ['scan', 'file-search', 'cpu', 'pen-tool', 'share-2'];
const _PHASE_TIPS  = [
  '读取文件，识别类型和结构',
  '提取文字内容，PDF/OCR 处理',
  'AI 理解内容，拆分知识点',
  '写入 Wiki 页面（新建或合并）',
  '重建知识关联图谱',
];

function _phaseIdx(progress) {
  const p = progress || 0;
  if (p >= 0.92) return 4;
  if (p >= 0.80) return 3;
  if (p >= 0.40) return 2;
  if (p >= 0.15) return 1;
  return 0;
}

function _phaseLabel(progress) {
  return _PHASES[_phaseIdx(progress)] || '初始化';
}

// Track which pipeline job cards have their log expanded
const _expandedLogs = new Set();

window.toggleJobLog = function(jobId) {
  if (_expandedLogs.has(jobId)) _expandedLogs.delete(jobId);
  else _expandedLogs.add(jobId);
  renderCompileMonitor();
};

function renderStatusBar() {
  const el = qs('#mat-status-bar');
  if (!el) return;
  const mats    = state.materials || [];
  const jobs    = state.jobs || [];
  const nAll    = mats.length;
  const nPend   = mats.filter(m => !m.compile_status || m.compile_status === 'uncompiled').length;
  const nRun    = mats.filter(m => m.compile_status === 'running').length;
  const nDone   = mats.filter(m => m.compile_status === 'done').length;
  const nErr     = mats.filter(m => m.compile_status === 'error').length;
  const nPages   = mats.reduce((s, m) => s + (m.pages_count || 0), 0);
  const nNorming = mats.filter(m => m.normalize_status === 'normalizing').length;
  const nNormed  = mats.filter(m => ['normalized','approved','review_needed'].includes(m.normalize_status)).length;
  const nReview  = 0; // review_needed treated same as normalized
  const nSlots   = 3;
  const nTotalRunning = nRun + nNorming;

  const concDots = Array.from({length: nSlots}, (_, i) =>
    `<span class="msb-dot ${i < nTotalRunning ? 'dot-active' : 'dot-idle'}" title="${i < nTotalRunning ? '处理中' : '空闲'}"></span>`
  ).join('');

  const stats = [
    { label: '全部',  val: nAll,   key: 'all' },
    { label: '待处理',val: nPend,  key: 'uncompiled', cls: nPend  ? 'msb-pending' : '' },
    { label: '已解析',val: nNormed,key: 'ready',      cls: nNormed? 'msb-normed'  : '' },
    { label: '完成',  val: nDone,  key: 'done',       cls: nDone  ? 'msb-done'    : '' },
    { label: '失败',  val: nErr,   key: 'error',      cls: nErr   ? 'msb-err'     : '' },
  ];

  const filter = state.matFilter || 'all';
  const statPills = stats.map(s => `
    <span class="msb-pill ${s.cls||''} ${filter===s.key?'msb-active':''}"
      onclick="actions.setMatFilter('${s.key}')">
      ${s.label} <b>${s.val}</b>
    </span>`).join('');

  const runBadge = nTotalRunning > 0
    ? `<span class="msb-running-badge">${icon('loader',10)} ${nTotalRunning > 1 ? `${nTotalRunning} 个` : ''}处理中…</span>` : '';

  const reviewBadge = '';

  // Single-task mode: batch buttons only visible when no task is running
  const batchNormBtn = nPend > 0 && !nTotalRunning
    ? `<button class="btn btn-sm btn-secondary msb-compile-btn"
        onclick="_msb_normalize_all(this)">
        ${icon('layers',11)} 标准化全部 <b>(${nPend})</b>
       </button>` : '';

  el.innerHTML = `
    <div class="msb-left">
      <div class="msb-conc">${concDots}
        <span class="msb-conc-txt">${nTotalRunning > 0 ? `处理中` : '空闲'}</span>
      </div>
      ${statPills}
      ${reviewBadge}
      ${nPages ? `<span class="msb-pages-total">${icon('file-text',10)} ${nPages} 页</span>` : ''}
    </div>
    <div class="msb-right">
      ${runBadge}
      ${batchNormBtn}
    </div>`;
  lucide.createIcons({ nodes: [el] });
}


window._msb_normalize_all = function(btn) {
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-xs"></span> 提交中…';
  const paths = (state.materials||[])
    .filter(m => !m.normalize_status || m.normalize_status === 'unprocessed' || m.normalize_status === 'error')
    .map(m => m.path);
  if (!paths.length) { toast('info','没有待标准化的文件'); btn.disabled=false; return; }
  api.normalizeBatch(state.activeRepo, paths)
    .then(d => {
      const now = Date.now();
      const starts = {...state.jobStartTimes};
      d.job_ids.forEach(jid => { starts[jid] = now; });
      set({ jobStartTimes: starts });
      toast('success', `已提交 ${d.job_ids.length} 个标准化任务`);
      actions.loadMaterials();
      d.job_ids.forEach((jid,i) => actions._streamJob(jid,'normalize',paths[i]));
    })
    .catch(e => toast('error','标准化失败：'+(e.message||e)))
    .finally(() => { btn.disabled=false; });
};


function _logClass(line) {
  if (!line) return '';
  if (line.includes('✅')) return 'log-success';
  if (line.includes('❌') || line.includes('失败')) return 'log-error';
  if (line.includes('调用 LLM') || line.includes('LLM 返回')) return 'log-llm';
  if (line.includes('写入页面')) return 'log-page';
  if (line.includes('图谱')) return 'log-graph';
  if (line.includes('大文档拆分') || line.includes('块 ') || line.includes('分块')) return 'log-chunk';
  if (line.includes('文本提取') || line.includes('PDF') || line.includes('OCR')) return 'log-extract';
  return '';
}

function _stripTimestamp(msg) {
  return (msg || '').replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '');
}

function _fmtElapsed(ms) {
  if (!ms || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

function _fmtChars(n) {
  if (!n) return '';
  return n >= 1000 ? Math.round(n / 100) / 10 + 'k' : n + '';
}

function _fileTypeInfo(name) {
  const ext = (name || '').split('.').pop().toLowerCase();
  const map = {
    pdf:  { color: 'ft-pdf',   icon: 'file-text',       label: 'PDF' },
    docx: { color: 'ft-word',  icon: 'file-text',       label: 'Word' },
    doc:  { color: 'ft-word',  icon: 'file-text',       label: 'Word' },
    xlsx: { color: 'ft-excel', icon: 'file-spreadsheet', label: 'Excel' },
    xls:  { color: 'ft-excel', icon: 'file-spreadsheet', label: 'Excel' },
    csv:  { color: 'ft-excel', icon: 'file-spreadsheet', label: 'CSV' },
    md:   { color: 'ft-md',    icon: 'file-code',       label: 'MD' },
    txt:  { color: 'ft-txt',   icon: 'file',            label: 'TXT' },
    png:  { color: 'ft-img',   icon: 'image',           label: 'PNG' },
    jpg:  { color: 'ft-img',   icon: 'image',           label: 'JPG' },
    jpeg: { color: 'ft-img',   icon: 'image',           label: 'JPG' },
    webp: { color: 'ft-img',   icon: 'image',           label: 'WebP' },
    gif:  { color: 'ft-img',   icon: 'image',           label: 'GIF' },
  };
  return map[ext] || { color: 'ft-other', icon: 'file', label: ext.toUpperCase() || 'FILE' };
}

// ── Tier badge with click-to-edit dropdown ────────────────────────
function _renderTierBadge(m) {
  const eff     = m.tier || 'T1';
  const isOver  = !!m.tier_override;
  const isPdf   = (m.name || '').toLowerCase().endsWith('.pdf');
  const cls     = `tier-badge tier-${eff}${isOver ? ' tier-override' : ''}`;
  const title   = isOver ? `T级别手动设置为 ${eff}（原始自动识别：${m.tier_auto||'T1'}）` : `T级别自动识别：${eff}`;
  if (!isPdf) {
    return `<span class="${cls}" title="${title}">${eff}</span>`;
  }
  // PDF: show dropdown menu on click
  const menuId = `tier-menu-${m.path.replace(/[^a-zA-Z0-9]/g,'_')}`;
  return `
    <span class="${cls} tier-editable" title="${title}"
          onclick="event.stopPropagation(); _toggleTierMenu('${esc(m.path)}','${menuId}')">
      ${eff}
    </span>
    <div id="${menuId}" class="tier-menu" style="display:none">
      ${['T1','T2','T3'].map(t => `
        <button class="tier-menu-item${eff===t&&isOver?' tier-menu-active':''}"
                onclick="event.stopPropagation();_closeTierMenus();actions.setTierOverride('${esc(m.path)}','${t}')">
          ${t} ${t==='T1'?'文字型':t==='T2'?'图密型':'扫描/全图'}
        </button>`).join('')}
      ${isOver ? `<button class="tier-menu-item tier-menu-reset"
                onclick="event.stopPropagation();_closeTierMenus();actions.setTierOverride('${esc(m.path)}',null)">
                ↩ 恢复自动识别
              </button>` : ''}
    </div>`;
}

function _toggleTierMenu(matPath, menuId) {
  _closeTierMenus();
  const el = document.getElementById(menuId);
  if (el) el.style.display = 'block';
  // Close on outside click
  setTimeout(() => document.addEventListener('click', _closeTierMenus, {once:true}), 0);
}

function _closeTierMenus() {
  document.querySelectorAll('.tier-menu').forEach(m => m.style.display = 'none');
}

function renderMaterials() {
  const el = qs('#materials-list');
  if (!el) return;
  const mats   = state.materials || [];
  const sel    = state.selectedMaterials;
  const nSel   = sel.size;
  const allSel = mats.length > 0 && nSel === mats.length;
  const filter = state.matFilter || 'all';

  if (!mats.length) {
    el.innerHTML = `
      <div class="ml-empty">
        ${icon('inbox', 28)}
        <p>暂无素材</p>
        <span>上传文件后在此管理</span>
      </div>`;
    lucide.createIcons({ nodes:[el] });
    return;
  }

  const visible = mats.filter(m => {
    if (filter === 'all') return true;
    if (filter === 'uncompiled') return !m.compile_status || m.compile_status === 'uncompiled';
    if (filter === 'ready') return ['normalized','approved','review_needed'].includes(m.normalize_status);
    return m.compile_status === filter;
  });

  const rows = visible.map(m => {
    const ft          = _fileTypeInfo(m.name);
    const checked     = sel.has(m.path) ? 'checked' : '';
    const s           = m.compile_status || 'uncompiled';
    const ns          = m.normalize_status || 'unprocessed';
    const isActive    = s === 'running';
    const isDone      = s === 'done';
    const isError     = s === 'error';
    const isNorming   = ns === 'normalizing';
    const isNormed    = ['normalized','approved'].includes(ns);
    const hasJob      = !!m.compile_job_id;
    const isSelected  = state.selectedMaterial === m.path;

    const job      = hasJob ? (state.jobs||[]).find(j => j.id === m.compile_job_id) : null;
    const progress = job ? (job.progress || 0) : 0;
    const startT   = hasJob ? state.jobStartTimes?.[m.compile_job_id] : null;
    const elapsed  = startT ? _fmtElapsed(Date.now() - startT) : '';

    // Dual phase dots
    const normDot   = `<span class="phase-dot phase-dot-norm ${isNorming?'dot-spin':isNormed?'dot-on':''}" title="标准化：${ns}"></span>`;
    const compileDot = `<span class="phase-dot phase-dot-compile ${isActive?'dot-spin':isDone?'dot-on':isError?'dot-err':''}" title="编译：${s}"></span>`;

    let statusBit;
    if (isNorming || isActive) {
      const pct = Math.round(progress * 100);
      statusBit = `
        <div class="mlr-running">
          <span class="mlr-phase-dot"></span>
          <span class="mlr-phase-name">${isNorming ? '标准化中…' : _phaseLabel(progress)}</span>
          ${!isNorming ? `<span class="mlr-pct">${pct}%</span>` : ''}
          ${elapsed ? `<span class="mlr-elapsed">${elapsed}</span>` : ''}
        </div>
        ${!isNorming ? `<div class="mlr-bar"><div class="mlr-fill" style="width:${pct}%"></div></div>` : ''}`;
    } else if (isDone) {
      const n = m.pages_count || 0;
      const chips = (m.pages_generated || []).slice(0, 4).map(p => {
        const stem = p.split('/').pop().replace('.md','');
        return `<span class="mlr-chip" onclick="actions.openPage('${esc(p)}')">${esc(stem)}</span>`;
      }).join('');
      const more = n > 4 ? `<span class="mlr-chip mlr-chip-more">+${n-4}</span>` : '';
      statusBit = `
        <div class="mlr-done">${icon('check-circle',10)} <span>${n} 页</span></div>
        ${chips || more ? `<div class="mlr-chips">${chips}${more}</div>` : ''}`;
    } else if (isError) {
      statusBit = `<div class="mlr-error">${icon('alert-circle',10)} 失败</div>`;
    } else if (isNormed) {
      statusBit = `<div class="mlr-normed">${icon('check',10)} 已解析，待编译</div>`;
    } else {
      statusBit = `<div class="mlr-pending">${icon('clock',10)} 待处理</div>`;
    }

    const rowCls = [
      sel.has(m.path)   ? 'mlr-selected'  : '',
      isActive          ? 'mlr-is-running' : '',
      isSelected        ? 'mlr-is-detail'  : '',
    ].filter(Boolean).join(' ');

    const normalizeBtn = !isNormed && !isNorming && !isActive
      ? `<button class="btn btn-ghost btn-xs" title="标准化"
          onclick="event.stopPropagation(); actions.normalizeMaterial('${esc(m.path)}')">
          ${icon('layers',11)}
         </button>` : '';

    const compileBtn = !isActive
      ? `<button class="btn btn-ghost btn-xs" title="${isNormed?'编译':'直接编译（跳过标准化）'}"
          onclick="event.stopPropagation(); actions.compileFile('${esc(m.path)}')">
          ${icon('zap',11)}
         </button>` : '';

    return `
      <div class="mat-lib-row ${rowCls}" data-path="${esc(m.path)}"
           onclick="actions.selectMaterial('${esc(m.path)}')">
        <input type="checkbox" class="mlr-cb" ${checked}
          onclick="event.stopPropagation()"
          onchange="actions.toggleSelectMaterial('${esc(m.path)}')" />
        <div class="mlr-dots">${normDot}${compileDot}</div>
        <div class="mlr-ficon ${ft.color}">${icon(ft.icon, 14)}</div>
        <div class="mlr-body">
          <div class="mlr-name-row">
            <span class="mlr-name" title="${esc(m.name)}">${esc(m.name)}</span>
            <span class="mlr-meta">${fmtSize(m.size)}</span>
            ${_renderTierBadge(m)}
          </div>
          ${statusBit}
        </div>
        <div class="mlr-actions" onclick="event.stopPropagation()">
          ${normalizeBtn}
          ${compileBtn}
          <button class="btn btn-ghost btn-xs" title="删除"
            onclick="actions.deleteMaterial('${esc(m.path)}','${esc(m.name)}')">
            ${icon('trash-2',11)}
          </button>
        </div>
      </div>`;
  }).join('');

  const selectAllRow = visible.length > 0 ? `
    <div class="ml-header-row">
      <input type="checkbox" ${allSel?'checked':''} onchange="actions.toggleSelectAll()" />
      <span class="ml-header-label">素材库 · ${mats.length} 个文件</span>
    </div>` : '';

  const emptyFilter = !visible.length && mats.length
    ? `<div class="ml-empty-filter">${icon('filter',13)} 无匹配项</div>` : '';

  el.innerHTML = selectAllRow + `<div class="mat-lib-list">${rows}${emptyFilter}</div>`;
  lucide.createIcons({ nodes:[el] });
}

function _truncate(s, n) {
  return s && s.length > n ? '…' + s.slice(-(n-1)) : (s || '');
}

// ── Pipeline step timeline helper ──────────────────────────────────
function _pipelineSteps(phIdx, isLive) {
  return _PHASES.map((ph, i) => {
    const done   = i < phIdx;
    const active = i === phIdx && isLive;
    const cls    = done ? 'pstep-done' : active ? 'pstep-active' : 'pstep-idle';
    const dot    = done
      ? `<div class="pstep-dot psd-done">${icon('check',9)}</div>`
      : active
        ? `<div class="pstep-dot psd-active"><span class="spinner-xs"></span></div>`
        : `<div class="pstep-dot psd-idle"></div>`;
    const line   = i < _PHASES.length - 1
      ? `<div class="pstep-line ${done?'psl-done':active?'psl-active':''}"></div>`
      : '';
    return `<div class="pstep ${cls}" title="${esc(_PHASE_TIPS[i])}">${dot}<span class="pstep-label">${ph}</span></div>${line}`;
  }).join('');
}

// ════════════════════════════════════════════════════════════════
// ── Normalize Panel helpers (nb-*) ───────────────────────────────
// ════════════════════════════════════════════════════════════════

let _nbTimerHandle = null;

function _nbStartTimer() {
  if (_nbTimerHandle) return;
  _nbTimerHandle = setInterval(() => {
    const p = state.normalizePanel;
    if (!p || p.phase === 'done') { _nbStopTimer(); return; }
    const secs = Math.floor((Date.now() - p.startTs) / 1000);
    const el = qs('#nb-elapsed');
    if (el) el.textContent = `${String(Math.floor(secs/60)).padStart(2,'0')}:${String(secs%60).padStart(2,'0')}`;
  }, 1000);
}

function _nbStopTimer() {
  if (_nbTimerHandle) { clearInterval(_nbTimerHandle); _nbTimerHandle = null; }
}

function _nbInitPageGrid(total) {
  const wrap = qs('#nb-page-grid-wrap');
  const grid = qs('#nb-page-grid');
  if (!wrap || !grid) return;
  wrap.style.display = '';
  grid.innerHTML = '';
  for (let i = 1; i <= total; i++) {
    const chip = document.createElement('div');
    chip.className = 'nb-chip nb-chip-pending';
    chip.id = `nb-pg-${i}`;
    chip.textContent = `p.${i}`;
    grid.appendChild(chip);
  }
}

function _nbSetPageChip(page, status, mode) {
  const chip = qs(`#nb-pg-${page}`);
  if (!chip) return;
  chip.className = `nb-chip nb-chip-${status === 'done' ? (mode === 'image' ? 'ocr' : mode === 'text_llm' ? 'llm' : 'direct') : status}`;
  const mIcon = status === 'running' ? '⟳' : status === 'error' ? '✗' : (mode === 'image' ? 'I' : mode === 'text_llm' ? 'T' : '');
  chip.innerHTML = `p.${page}${mIcon ? `<span class="nb-chip-mode">${mIcon}</span>` : ''}`;
}

function _nbUpdateHeader(ev) {
  const tierEl = qs('#nb-tier');
  if (tierEl) {
    const tierColors = { 'T1':'#22c55e','T1+':'#3b82f6','T2':'#f59e0b','T3':'#ef4444' };
    const metaLabels = { 'presentation':'演示/画册','scan':'扫描件','doc':'文档','unknown':'' };
    const col = tierColors[ev.tier] || '#7c6af7';
    const ml  = metaLabels[ev.meta_hint] || '';
    tierEl.innerHTML = `<span style="background:${col}22;color:${col};border:1px solid ${col}44;
      padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600">${ev.tier} · ${ev.total}页</span>
      ${ml ? `<span style="font-size:10px;opacity:0.6;margin-left:6px">${ml}</span>` : ''}
      <span style="font-size:10px;opacity:0.5;margin-left:6px">
        直提 ${ev.direct_pages}页 · LLM ${ev.llm_pages}页 · OCR ${ev.image_pages}页
      </span>`;
  }
  const msgEl = qs('#nb-status-msg');
  if (msgEl) msgEl.textContent = `共 ${ev.total} 页，正在并发处理…`;
}

function _nbUpdateProgress(done, total) {
  const pct = total > 0 ? Math.round(done / total * 100) : 0;
  const fill = qs('#nb-fill');  if (fill) fill.style.width = pct + '%';
  const pctEl = qs('#nb-pct'); if (pctEl) pctEl.textContent = pct + '%';
  const msgEl = qs('#nb-status-msg');
  if (msgEl && total > 1) msgEl.textContent = `${done}/${total} 页已完成`;
}

function _nbRenderDoneHeader() {
  const p = state.normalizePanel;
  if (!p) return;
  const hdr = qs('#nb-running-header');
  if (!hdr) return;
  const secs = Math.round((Date.now() - p.startTs) / 1000);
  const done = Object.values(p.pages).filter(x=>x.status==='done').length;
  hdr.innerHTML = `
    <div class="nb-done-banner">
      <span class="nb-done-icon">✅</span>
      <div>
        <div class="nb-done-title">标准化完成</div>
        <div class="nb-done-meta">${p.total}页 · ${p.chars.toLocaleString()}字符 · 耗时 ${secs}s</div>
      </div>
      <button class="btn btn-sm btn-ghost" style="margin-left:auto"
        onclick="set({normalizePanel:null});renderDetailPanel()">
        ${icon('x',12)} 关闭
      </button>
    </div>`;
}

// ── Detail Panel ───────────────────────────────────────────────────

function renderDetailPanel() {
  const el = qs('#compile-monitor');
  if (!el) return;
  const matPath = state.selectedMaterial;
  if (!matPath) { renderCompileMonitor(); return; }

  const m   = (state.materials||[]).find(x => x.path === matPath);
  if (!m) { renderCompileMonitor(); return; }

  const ns  = m.normalize_status || 'unprocessed';
  const cs  = m.compile_status   || 'uncompiled';
  const ft  = _fileTypeInfo(m.name);

  // ── Header
  const header = `
    <div class="dp-header">
      <div class="dp-ficon ${ft.color}">${icon(ft.icon, 16)}</div>
      <div class="dp-title">
        <div class="dp-name">${esc(m.name)}</div>
        <div class="dp-meta">${fmtSize(m.size)} · ${m.tier||'T1'} · 修改 ${new Date(m.modified*1000).toLocaleDateString()}</div>
      </div>
      <button class="btn btn-ghost btn-xs dp-close" onclick="actions.selectMaterial('${esc(matPath)}')" title="关闭">
        ${icon('x', 14)}
      </button>
    </div>`;

  // ── Phase 0: Normalize
  const normStatusMap = {
    unprocessed:  ['dot-idle',  '未处理',   'text-2'],
    normalizing:  ['dot-spin',  '标准化中…','text-accent'],
    interrupted:  ['dot-err',   '已中断',   'text-warn'],
    normalized:   ['dot-on',    '已标准化', 'text-success'],
    review_needed:['dot-on',    '已解析',   'text-success'],
    approved:     ['dot-on',    '已审核',   'text-success'],
    error:        ['dot-err',   '失败',     'text-err'],
  };
  const [nCls, nLabel] = normStatusMap[ns] || normStatusMap.unprocessed;

  const normalizeAction = (ns === 'unprocessed' || ns === 'error' || ns === 'interrupted')
    ? `<button class="btn btn-sm btn-primary" onclick="actions.normalizeMaterial('${esc(matPath)}')">
        ${icon('layers',11)} ${ns === 'interrupted' ? '重新解析' : '开始标准化'}
       </button>`
    : (ns !== 'normalizing'
       ? `<button class="btn btn-sm btn-ghost" onclick="actions.normalizeMaterial('${esc(matPath)}')">
           ${icon('refresh-cw',11)} 重新标准化
          </button>`
       : '');

  // ── Normalize Panel (replaces loading section when running) ────
  const nbActive = state.normalizePanel?.matPath === matPath;
  let processedSection = '';
  if (nbActive) {
    processedSection = `
      <div class="nb-panel" id="nb-panel">
        <div id="nb-running-header">
          <div class="nb-header-row">
            <div id="nb-tier" class="nb-tier-area">
              <span class="nb-tier-spin"></span> 正在分析文件类型…
            </div>
            <span id="nb-elapsed" class="nb-elapsed">00:00</span>
          </div>
          <div class="nb-progress-row">
            <div class="nb-progress-bar">
              <div class="nb-progress-fill" id="nb-fill" style="width:0%"></div>
            </div>
            <span class="nb-pct" id="nb-pct">0%</span>
          </div>
          <div class="nb-status-msg" id="nb-status-msg">正在提交任务…</div>
        </div>
        <div class="nb-page-grid-wrap" id="nb-page-grid-wrap" style="display:none">
          <div class="nb-page-grid-label">页面解析进度</div>
          <div class="nb-page-grid" id="nb-page-grid"></div>
        </div>
        <div class="nb-log-header">
          <span>${icon('terminal',11)} 解析日志</span>
        </div>
        <div class="nb-log-stream wl-stream" id="nb-log-stream">
          <div class="wl-row" style="opacity:0.4">
            <span class="wl-icon">·</span>
            <span class="wl-text">等待解析开始…</span>
          </div>
        </div>
      </div>`;
  } else if (state.processedContent !== null) {
    const isEdited = state.processedEdited;
    processedSection = `
      <div class="dp-section dp-section-grow">
        <div class="dp-section-header">
          <span class="dp-section-title">${icon('file-text',12)} 标准化内容</span>
          <div class="dp-section-actions">
            ${isEdited ? `<button class="btn btn-xs btn-primary" onclick="actions.saveProcessedEdit('${esc(matPath)}')">保存</button>` : ''}
          </div>
        </div>
        <textarea id="processed-editor-ta" class="processed-editor"
          oninput="state.processedEdited=true;state.processedContent=this.value"
          placeholder="标准化后的 Markdown 内容">${esc(state.processedContent)}</textarea>
      </div>`;
  } else if (ns === 'normalizing') {
    processedSection = `<div class="dp-section dp-loading">${icon('loader',14)} 正在提取文本…</div>`;
  } else if (['normalized','approved','review_needed'].includes(ns)) {
    processedSection = `<div class="dp-section dp-loading">${icon('loader',14)} 加载标准化内容…</div>`;
  }

  const t3Notice = '';

  // ── Route preview
  let routeSection = '';
  if (state.routeLoading) {
    routeSection = `<div class="dp-section dp-loading">${icon('loader',14)} 路由分析中…</div>`;
  } else if (state.routePlan) {
    const plan = state.routePlan;
    const updateItems = plan.update.map(p =>
      `<li class="rp-item rp-update">${icon('edit-2',10)} ${esc(p.title||p.slug)}</li>`).join('');
    const createItems = plan.create.map(p =>
      `<li class="rp-item rp-create">${icon('plus',10)} ${esc(p.title||p.slug)}</li>`).join('');
    routeSection = `
      <div class="dp-section">
        <div class="dp-section-header">
          <span class="dp-section-title">${icon('git-branch',12)} 编译路由预览</span>
          <button class="btn btn-xs btn-ghost" onclick="state.routePlan=null; renderMaterialsView()">清除</button>
        </div>
        ${plan.reasoning ? `<div class="rp-reasoning">${esc(plan.reasoning)}</div>` : ''}
        <ul class="rp-list">
          ${updateItems}
          ${createItems}
          ${(!updateItems && !createItems) ? '<li class="rp-item">（无匹配页面）</li>' : ''}
        </ul>
        <div class="dp-section-footer">
          <button class="btn btn-sm btn-primary" onclick="actions.confirmCompile('${esc(matPath)}')">
            ${icon('zap',11)} 直接编译（跳过路由）
          </button>
        </div>
      </div>`;
  }

  // ── Phase 1-5: Compile
  const compileStatusMap = {
    uncompiled: ['dot-idle',  '未编译',  'text-2'],
    running:    ['dot-spin',  '编译中…', 'text-accent'],
    done:       ['dot-on',    '已完成',  'text-success'],
    error:      ['dot-err',   '失败',    'text-err'],
  };
  const [cCls, cLabel] = compileStatusMap[cs] || compileStatusMap.uncompiled;

  const canCompile = ['normalized','approved','review_needed'].includes(ns) || ns === 'unprocessed';
  const compileAction = cs !== 'running'
    ? `<div class="dp-compile-actions">
        ${canCompile && ['normalized','approved'].includes(ns)
          ? `<button class="btn btn-xs btn-ghost" onclick="actions.showRoutePreview('${esc(matPath)}')">
              ${icon('git-branch',11)} 路由预览
             </button>` : ''}
        <button class="btn btn-sm btn-primary" onclick="actions.compileFile('${esc(matPath)}')">
          ${icon('zap',11)} ${ns === 'unprocessed' ? '直接编译' : '编译'}
        </button>
       </div>`
    : '';

  let compileResults = '';
  if (cs === 'done' && m.pages_generated?.length) {
    const chips = m.pages_generated.map(p => {
      const stem = p.split('/').pop().replace('.md','');
      return `<span class="mlr-chip" onclick="actions.openPage('${esc(p)}')">${esc(stem)}</span>`;
    }).join('');
    compileResults = `
      <div class="dp-section">
        <div class="dp-section-header"><span class="dp-section-title">${icon('file-text',12)} 生成页面</span></div>
        <div class="mlr-chips">${chips}</div>
      </div>`;
  }

  el.innerHTML = `
    <div class="detail-panel">
      ${header}
      <div class="dp-body">
        <div class="dp-phase-row">
          <span class="dp-phase ${nCls}">
            <span class="phase-dot ${nCls}"></span> P0 标准化 · ${nLabel}
          </span>
          ${normalizeAction}
        </div>
        ${processedSection}
        ${t3Notice}
        ${routeSection}
        <div class="dp-phase-row">
          <span class="dp-phase ${cCls}">
            <span class="phase-dot ${cCls}"></span> P1-5 编译 · ${cLabel}
          </span>
          ${compileAction}
        </div>
        ${compileResults}
      </div>
    </div>`;
  lucide.createIcons({ nodes: [el] });
}


function renderCompileMonitor() {
  const el = qs('#compile-monitor');
  if (!el) return;

  const allJobs = state.jobs || [];
  const running = allJobs.filter(j => j.status === 'running');
  const pending = allJobs.filter(j => j.status === 'pending');
  const recent  = allJobs
    .filter(j => ['done', 'error', 'cancelled', 'interrupted'].includes(j.status))
    .slice(0, 5);
  const hasActive = running.length > 0 || pending.length > 0;

  // ── Running pipeline cards ──────────────────────────────────────
  function _runningCard(j) {
    const fname   = (j.params?.material || j.id).split('/').pop();
    const ft      = _fileTypeInfo(fname);
    const p       = j.progress || 0;
    const phIdx   = _phaseIdx(p);
    const pct     = Math.round(p * 100);
    const startT  = state.jobStartTimes?.[j.id];
    const elapsed = startT ? _fmtElapsed(Date.now() - startT) : '';
    const msg     = _stripTimestamp(state.jobMessages?.[j.id] || j.message || '');
    const logOpen = _expandedLogs.has(j.id);

    // Inline log lines (last 8 lines)
    const logs     = state.logDrawerJobId === j.id ? state.logDrawerLogs || [] : [];
    const logLines = logs.slice(-8).map(l =>
      `<div class="pl-line ${_logClass(l)}">${esc(l)}</div>`
    ).join('') || '<div class="pl-line">等待日志…</div>';

    const isCancelling = j.status === 'cancelling';
    return `
      <div class="pipeline-card pc-running${isCancelling?' pc-cancelling':''}" data-job="${j.id}">
        <div class="pc-head">
          <div class="pc-ficon ${ft.color}">${icon(ft.icon,14)}</div>
          <div class="pc-title">
            <span class="pc-fname">${esc(fname)}</span>
            <span class="pc-tier">${m_tier(fname)}</span>
          </div>
          <div class="pc-time">
            ${isCancelling
              ? `<span class="pc-cancelling-badge">${icon('loader',10)} 取消中…</span>`
              : `<span class="live-dot" title="实时"></span>`}
            ${elapsed ? `<span class="pc-elapsed" data-elapsed="${j.id}">${elapsed}</span>` : ''}
            <span class="pc-alive-badge" id="wb-alive" style="display:none;font-size:10px;opacity:0.5;margin-left:4px"></span>
          </div>
          ${!isCancelling ? `
          <button class="pc-cancel-btn" title="取消任务"
            onclick="event.stopPropagation();actions.cancelJob('${j.id}')">
            ${icon('x',11)}
          </button>` : ''}
        </div>
        <div class="pc-steps">${_pipelineSteps(phIdx, true)}</div>
        <div class="pc-progress-row">
          <div class="pc-bar" id="wb-bar">
            <div class="pc-bar-fill" id="wb-bar-fill" data-job-bar="${j.id}" style="width:${pct}%"></div>
          </div>
          <span class="pc-pct" id="wb-bar-pct" data-job-pct="${j.id}">${pct}%</span>
        </div>
        <div id="wb-waiting-label" class="pc-waiting-label" style="display:none"></div>
        ${msg ? `<div class="pc-msg" data-job-msg="${j.id}">${esc(msg)}</div>` : ''}
        <div id="wb-synth-panel" class="wb-synth-panel" style="display:none">
          <div class="wb-synth-header" id="wb-synth-hdr">知识合成</div>
          <div class="wb-synth-grid" id="wb-synth-grid"></div>
        </div>
        <div class="pc-log-toggle" onclick="toggleJobLog('${j.id}'); actions.showLogDrawer('${j.id}')">
          ${icon('terminal',10)}
          ${logOpen ? '收起日志 ▲' : '展开日志 ▼'}
        </div>
        ${logOpen ? `<div class="pc-log-inline">${logLines}</div>` : ''}
      </div>`;
  }

  // Helper to get tier from filename (for display in pipeline card)
  function m_tier(fname) {
    const ext = (fname||'').split('.').pop().toLowerCase();
    const t = { txt:'T0', md:'T0', pdf:'T1', docx:'T1', doc:'T1',
                xlsx:'T1', xls:'T1', csv:'T1',
                png:'T3', jpg:'T3', jpeg:'T3', webp:'T3', gif:'T3' };
    return t[ext] ? `<span class="tier-badge tier-${t[ext]}">${t[ext]}</span>` : '';
  }

  // ── Queued cards ────────────────────────────────────────────────
  function _queueCard(j) {
    const fname = (j.params?.material || j.id).split('/').pop();
    const ft    = _fileTypeInfo(fname);
    return `
      <div class="pipeline-card pc-queue">
        <div class="pc-ficon ${ft.color}">${icon(ft.icon,13)}</div>
        <div class="pc-title">
          <span class="pc-fname">${esc(fname)}</span>
          <span class="pc-queue-label">${icon('clock',10)} 排队中</span>
        </div>
      </div>`;
  }

  // ── Completed job cards ─────────────────────────────────────────
  function _doneCard(j) {
    const fname         = (j.params?.material || j.id).split('/').pop();
    const ft            = _fileTypeInfo(fname);
    const isDone        = j.status === 'done';
    const isCancelled   = j.status === 'cancelled';
    const isInterrupted = j.status === 'interrupted';
    const pages         = j.result?.pages_created || [];
    const n             = pages.length;

    const chips = pages.slice(0, 5).map(p => {
      const stem = p.split('/').pop().replace('.md','');
      return `<span class="dc-chip" onclick="actions.openPage('${esc(p)}')">${esc(stem)}</span>`;
    }).join('');
    const moreChip = n > 5 ? `<span class="dc-chip dc-chip-more">+${n-5}</span>` : '';

    const isNormalize = j.type === 'normalize';
    const rerunLabel  = isNormalize ? '重新解析' : '重新编译';

    const statusBadge = isDone
      ? `<span class="pc-done-badge">${icon('check-circle',11)} ${n} 页</span>`
      : isCancelled
        ? `<span class="pc-cancelled-badge">${icon('x',11)} 已取消</span>`
        : isInterrupted
          ? `<span class="pc-interrupted-badge">${icon('zap-off',11)} 已中断</span>`
          : `<span class="pc-err-badge">${icon('x-circle',11)} 失败</span>`;

    const cardCls = isDone ? '' : isCancelled ? 'pc-cancelled' : isInterrupted ? 'pc-interrupted' : 'pc-err';

    return `
      <div class="pipeline-card pc-done ${cardCls}"
           onclick="actions.showLogDrawer('${j.id}')">
        <div class="pc-done-head">
          <div class="pc-ficon ${ft.color}">${icon(ft.icon,13)}</div>
          <span class="pc-fname">${esc(fname)}</span>
          ${statusBadge}
          ${isDone ? `<span class="dc-log-hint" title="查看日志">${icon('terminal',10)}</span>` : ''}
          ${isInterrupted ? `
          <button class="pc-rerun-btn" title="${rerunLabel}"
            onclick="event.stopPropagation();actions.rerunInterruptedJob('${j.id}')">
            ${icon('refresh-cw',10)} ${rerunLabel}
          </button>` : ''}
          <button class="pc-dismiss-btn" title="关闭"
            onclick="event.stopPropagation();${isInterrupted ? `actions.dismissInterruptedJob('${j.id}')` : `actions.dismissJob('${j.id}')`}">
            ${icon('x',10)}
          </button>
        </div>
        ${isDone && chips ? `<div class="dc-chips">${chips}${moreChip}</div>` : ''}
      </div>`;
  }

  // ── Idle state ──────────────────────────────────────────────────
  if (!hasActive && !recent.length) {
    el.innerHTML = `
      <div class="pipeline-idle">
        <div class="pi-icon">${icon('activity', 24)}</div>
        <div class="pi-title">加工流水线空闲</div>
        <div class="pi-sub">
          <div class="pi-steps">${_pipelineSteps(-1, false)}</div>
          <p>选中素材后点击 ${icon('zap',11)} 开始编译，AI 将逐步处理每个阶段</p>
        </div>
      </div>`;
    lucide.createIcons({ nodes:[el] });
    return;
  }

  // ── Render sections ─────────────────────────────────────────────
  const runningHtml = running.length
    ? `<div class="pp-section">
        <div class="pp-sec-title">${icon('cpu',11)} 正在解析 (${running.length}/3)</div>
        ${running.map(_runningCard).join('')}
       </div>` : '';

  const queueHtml = pending.length
    ? `<div class="pp-section">
        <div class="pp-sec-title">${icon('clock',11)} 排队中 (${pending.length})</div>
        ${pending.map(_queueCard).join('')}
       </div>` : '';

  const doneHtml = recent.length
    ? `<div class="pp-section">
        <div class="pp-sec-title">${icon('check-circle',11)} 最近完成</div>
        ${recent.map(_doneCard).join('')}
       </div>` : '';

  el.innerHTML = `<div class="pipeline-panel">${runningHtml}${queueHtml}${doneHtml}</div>`;
  lucide.createIcons({ nodes:[el] });
}

// ── D3 Graph ───────────────────────────────────────────────────────
let _sim = null;

function drawGraph(data) {
  const svgEl = qs('#graph-svg');
  if (!svgEl || !data) return;
  const { nodes, edges } = data;

  const W = svgEl.clientWidth  || svgEl.parentElement?.clientWidth  || 800;
  const H = svgEl.clientHeight || svgEl.parentElement?.clientHeight || 600;

  const svg = d3.select(svgEl);
  svg.selectAll('*').remove();

  if (!nodes.length) {
    svg.append('text')
      .attr('x','50%').attr('y','50%')
      .attr('text-anchor','middle')
      .attr('fill','var(--text-2)')
      .attr('font-size','13')
      .attr('font-family','Inter,sans-serif')
      .text('知识库为空，暂无图谱数据');
    state.graphRendered = true;
    return;
  }

  const g = svg.append('g');
  svg.call(d3.zoom().scaleExtent([0.1,5])
    .on('zoom', ({transform}) => g.attr('transform', transform)));

  const nData = nodes.map(n => ({...n}));
  const lData = edges.map(e => ({...e}));

  const n = nData.length;
  // Scale forces with node count: more nodes → more repulsion + longer links
  const chargeStr  = Math.max(-600, -180 - n * 18);
  const linkDist   = Math.min(160, 90 + n * 4);

  // Pre-scatter nodes around center so they don't all start at (0,0)
  const cx = W / 2, cy = H / 2;
  nData.forEach((d, i) => {
    if (d.x == null || d.y == null) {
      const angle = (2 * Math.PI * i) / nData.length;
      const r = Math.min(W, H) * 0.22;
      d.x = cx + r * Math.cos(angle);
      d.y = cy + r * Math.sin(angle);
    }
  });

  if (_sim) _sim.stop();
  _sim = d3.forceSimulation(nData)
    .force('link',    d3.forceLink(lData).id(d=>d.id).distance(linkDist).strength(0.35))
    .force('charge',  d3.forceManyBody().strength(chargeStr).distanceMax(500))
    .force('center',  d3.forceCenter(cx, cy).strength(0.04))
    .force('collide', d3.forceCollide(d => nodeR(d) + 22).strength(0.8).iterations(3))
    .alphaDecay(0.018)
    .velocityDecay(0.4)
    .stop();

  // Pre-warm: run ticks synchronously so nodes start near their final positions
  const warmupTicks = Math.min(200, 30 + n * 8);
  for (let i = 0; i < warmupTicks; i++) _sim.tick();
  _sim.restart();

  const link = g.append('g')
    .selectAll('line').data(lData).join('line')
    .attr('class','graph-link');

  const node = g.append('g')
    .selectAll('g').data(nData).join('g')
    .style('cursor','pointer')
    .call(d3.drag()
      .on('start', (e,d)=>{ if(!e.active) _sim.alphaTarget(0.3).restart(); d.fx=d.x; d.fy=d.y; })
      .on('drag',  (e,d)=>{ d.fx=e.x; d.fy=e.y; })
      .on('end',   (e,d)=>{ if(!e.active) _sim.alphaTarget(0); d.fx=null; d.fy=null; }))
    .on('click', (_e,d)=>{ if(d.path) actions.loadPage(d.path); })
    .on('mouseenter', (e,d)=>showTip(e,d))
    .on('mouseleave', hideTip);

  // Glow halo
  node.append('circle')
    .attr('r', d => nodeR(d) + 4)
    .attr('fill', d => d.color||'#7c6af7')
    .attr('fill-opacity', 0.08)
    .attr('pointer-events','none');

  // Active page node id (rel-path format: "会员体系/会员分级规则")
  const activeNodeId = (state.activePage || '')
    .replace(/^pages\//, '').replace(/\.md$/, '');

  // Main circle
  node.append('circle')
    .attr('r', d => nodeR(d))
    .attr('fill', d => d.color||'#7c6af7')
    .attr('fill-opacity', 0.82)
    .attr('stroke', d => d.id === activeNodeId ? '#fff' : (d.color||'#7c6af7'))
    .attr('stroke-opacity', d => d.id === activeNodeId ? 1 : 0.4)
    .attr('stroke-width', d => d.id === activeNodeId ? 3 : 2.5);

  // Active node outer ring
  node.filter(d => d.id === activeNodeId)
    .append('circle')
    .attr('r', d => nodeR(d) + 4)
    .attr('fill', 'none')
    .attr('stroke', '#fff')
    .attr('stroke-opacity', 0.4)
    .attr('stroke-width', 1.5)
    .attr('stroke-dasharray', '3 3')
    .attr('pointer-events', 'none');

  // Labels
  const label = g.append('g')
    .selectAll('text').data(nData).join('text')
    .attr('class','graph-label')
    .text(d => d.title||d.id.split('/').pop())
    .attr('text-anchor','middle')
    .attr('dy', d => nodeR(d) + 12)
    .attr('font-weight', d => d.id === activeNodeId ? '600' : '400');

  const statsEl = qs('#graph-stats');
  if (statsEl) statsEl.textContent = `${nodes.length} 节点  ·  ${edges.length} 连接`;

  _sim.on('tick', () => {
    link.attr('x1',d=>d.source.x).attr('y1',d=>d.source.y)
        .attr('x2',d=>d.target.x).attr('y2',d=>d.target.y);
    node.attr('transform', d=>`translate(${d.x},${d.y})`);
    label.attr('x',d=>d.x).attr('y',d=>d.y);
  });

  state.graphRendered = true;
}

function nodeR(d) {
  // Smaller base size; weight-based scaling capped at 14px max radius
  return Math.min(Math.sqrt((d.weight||1)) * 2.2 + 4, 14);
}

function showTip(e, d) {
  const tip  = qs('#graph-tooltip');
  const wrap = qs('#view-graph');
  if (!tip || !wrap) return;
  const rect = wrap.getBoundingClientRect();
  tip.style.display = 'block';
  tip.style.left = (e.clientX - rect.left + 14) + 'px';
  tip.style.top  = (e.clientY - rect.top  - 12) + 'px';
  const backlinks = Math.max(0, Math.round(((d.weight||1) - 1) / 2));
  tip.innerHTML  = `
    <div class="graph-tooltip-title">${esc(d.title||d.id.split('/').pop())}</div>
    ${d.category ? `<div class="graph-tooltip-cat">${esc(d.category)}</div>` : ''}
    <div class="graph-tooltip-path">${esc(d.path||'')}</div>
    <div class="graph-tooltip-meta">${backlinks} 个反向链接</div>`;
}
function hideTip() {
  const tip = qs('#graph-tooltip'); if (tip) tip.style.display = 'none';
}

// ── Modals ─────────────────────────────────────────────────────────
function showModal(title, bodyHtml) {
  qs('#modal-title').textContent = title;
  qs('#modal-body').innerHTML = bodyHtml;
  qs('#modal-overlay').classList.remove('hidden');
  lucide.createIcons({ nodes: [qs('#modal-body')] });
  setTimeout(() => { qs('#modal-body input')?.focus(); }, 50);
}
function closeModal() { qs('#modal-overlay').classList.add('hidden'); }

// ── Repo creation wizard ──────────────────────────────────────────
const _SCHEMA_TPLS = [
  { id: 'general',  icon: 'book-open',   label: '通用',   desc: '适合各类知识积累，无特定约束' },
  { id: 'business', icon: 'briefcase',   label: '业务规则', desc: '规范、流程、FAQ，适合企业内部知识' },
  { id: 'research', icon: 'microscope',  label: '研究调研', desc: '洞见、数据、方法论，适合研究型知识' },
  { id: 'project',  icon: 'kanban',      label: '项目管理', desc: '决策、需求、会议纪要，适合项目团队' },
];

function showCreateRepoModal() {
  let _step = 1;
  let _template = 'general';

  function _render() {
    const body = qs('#modal-body');
    if (_step === 1) {
      body.innerHTML = `
        <div class="wizard-steps">
          <div class="wz-step wz-active">1</div>
          <div class="wz-line"></div>
          <div class="wz-step">2</div>
        </div>
        <div class="form-group">
          <label class="form-label">知识库名称</label>
          <input class="form-input" id="inp-rname" placeholder="my-wiki" autocomplete="off">
          <span class="form-hint">字母、数字、连字符、下划线、中文</span>
        </div>
        <div class="form-group">
          <label class="form-label">描述（可选）</label>
          <input class="form-input" id="inp-rdesc" placeholder="简要说明这个知识库的用途">
        </div>
        <div class="form-actions">
          <button class="btn btn-ghost" onclick="closeModal()">取消</button>
          <button class="btn btn-primary" id="btn-wz-next">下一步 →</button>
        </div>`;
      lucide.createIcons({ nodes: [body] });
      setTimeout(() => { qs('#inp-rname')?.focus(); }, 50);
      qs('#btn-wz-next').addEventListener('click', () => {
        const name = (qs('#inp-rname')?.value||'').trim();
        if (!name) { qs('#inp-rname').focus(); return; }
        window._wizRepoName = name;
        window._wizRepoDesc = (qs('#inp-rdesc')?.value||'').trim();
        _step = 2;
        _render();
      });
      qs('#inp-rname')?.addEventListener('keydown', e => {
        if (e.key === 'Enter') qs('#btn-wz-next')?.click();
      });
    } else if (_step === 2) {
      const tplCards = _SCHEMA_TPLS.map(t => `
        <div class="wz-tpl-card ${_template===t.id ? 'wz-tpl-selected' : ''}"
             data-tpl="${t.id}" onclick="_wizSelectTpl('${t.id}')">
          <div class="wz-tpl-icon"><i data-lucide="${t.icon}"></i></div>
          <div class="wz-tpl-info">
            <div class="wz-tpl-label">${esc(t.label)}</div>
            <div class="wz-tpl-desc">${esc(t.desc)}</div>
          </div>
          <div class="wz-tpl-check">${icon('check', 14)}</div>
        </div>`).join('');
      body.innerHTML = `
        <div class="wizard-steps">
          <div class="wz-step wz-done">${icon('check',12)}</div>
          <div class="wz-line wz-line-done"></div>
          <div class="wz-step wz-active">2</div>
        </div>
        <div class="form-group">
          <label class="form-label">选择知识库模板</label>
          <div class="wz-tpl-list">${tplCards}</div>
          <span class="form-hint">模板决定 AI 编译时遵循的规范，创建后可通过 Prism Agent 调整</span>
        </div>
        <div class="form-actions">
          <button class="btn btn-ghost" id="btn-wz-back">← 返回</button>
          <button class="btn btn-primary" id="btn-wz-create">创建知识库</button>
        </div>`;
      lucide.createIcons({ nodes: [body] });
      qs('#btn-wz-back').addEventListener('click', () => {
        _step = 1;
        _render();
        // Restore previously entered values
        setTimeout(() => {
          const nameEl = qs('#inp-rname');
          const descEl = qs('#inp-rdesc');
          if (nameEl) nameEl.value = window._wizRepoName || '';
          if (descEl) descEl.value = window._wizRepoDesc || '';
        }, 10);
      });
      qs('#btn-wz-create').addEventListener('click', async () => {
        const name = window._wizRepoName || '';
        const desc = window._wizRepoDesc || '';
        await _submitRepo(name, desc, _template);
      });
    }
    window._wizSelectTpl = (id) => {
      _template = id;
      document.querySelectorAll('.wz-tpl-card').forEach(c =>
        c.classList.toggle('wz-tpl-selected', c.dataset.tpl === id)
      );
    };
  }

  showModal('新建知识库', '<div></div>');
  _render();
}

async function _submitRepo(name, desc, template) {
  if (!name) return;
  const btn = qs('#btn-wz-create');
  if (btn) { btn.disabled = true; btn.textContent = '创建中…'; }
  if (await actions.createRepo(name, desc, template)) closeModal();
  else if (btn) { btn.disabled = false; btn.textContent = '创建知识库'; }
}

// Legacy fallback (step-1 Enter key) — delegates to the wizard's stored values
window._legacySubmitRepo = async function() {
  const name = (qs('#inp-rname')?.value||window._wizRepoName||'').trim();
  const desc = (qs('#inp-rdesc')?.value||window._wizRepoDesc||'').trim();
  if (!name) return;
  if (await actions.createRepo(name, desc, 'general')) closeModal();
};

function showRepoSettingsModal(repoName) {
  const repo = state.repos.find(r => r.name === repoName);
  const createdAt = repo ? fmtDate(repo.created_at) : '—';
  const pageCount  = repo ? (repo.page_count || 0) : 0;
  showModal('知识库设置', `
    <div class="repo-info-row">
      ${icon('database', 14)} <span>${esc(repoName)}</span>
    </div>
    <div style="display:flex;gap:20px;font-size:12px;color:var(--text-2);padding:0 2px">
      <span>创建时间：${esc(createdAt)}</span>
      <span>页面数：${pageCount}</span>
    </div>
    <div class="danger-zone">
      <div class="danger-zone-title">危险区域</div>
      <div class="form-group">
        <label class="form-label">输入知识库名称 <strong style="color:var(--text-0)">${esc(repoName)}</strong> 以确认删除</label>
        <input class="form-input" id="inp-delete-confirm"
          placeholder="${esc(repoName)}" autocomplete="off">
      </div>
      <div class="form-actions">
        <button class="btn btn-ghost" onclick="closeModal()">取消</button>
        <button class="btn btn-danger" id="btn-do-delete" disabled
          onclick="_submitDeleteRepo('${esc(repoName)}')">删除知识库</button>
      </div>
    </div>`);

  lucide.createIcons({ nodes: [qs('.modal')] });

  const inp = qs('#inp-delete-confirm');
  const btn = qs('#btn-do-delete');
  inp?.addEventListener('input', () => {
    btn.disabled = inp.value.trim() !== repoName;
  });
  inp?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !btn.disabled) _submitDeleteRepo(repoName);
  });
}

window._submitDeleteRepo = async function(repoName) {
  const inp = qs('#inp-delete-confirm');
  if (!inp || inp.value.trim() !== repoName) return;
  await actions.deleteRepo(repoName);
};

function showCreatePageModal() {
  if (!state.activeRepo) { toast('error','请先选择知识库'); return; }
  showModal('新建页面', `
    <div class="form-group">
      <label class="form-label">标题</label>
      <input class="form-input" id="inp-ptitle" placeholder="概念名称" autocomplete="off">
    </div>
    <div class="form-group">
      <label class="form-label">路径</label>
      <input class="form-input" id="inp-ppath" placeholder="pages/concept-name">
      <span class="form-hint">无需 .md 后缀</span>
    </div>
    <div class="form-actions">
      <button class="btn btn-ghost" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="_submitPage()">创建</button>
    </div>`);

  const ti = qs('#inp-ptitle'), pi = qs('#inp-ppath');
  let pathEdited = false;
  ti?.addEventListener('input', () => {
    if (!pathEdited) {
      const slug = ti.value.toLowerCase().replace(/\s+/g,'-').replace(/[^\w\u4e00-\u9fff-]/g,'');
      if (pi) pi.value = `pages/${slug}`;
    }
  });
  pi?.addEventListener('input', () => { pathEdited = !!pi.value; });
  ti?.addEventListener('keydown', e => { if(e.key==='Enter') _submitPage(); });
}

window._submitPage = async function() {
  const title = (qs('#inp-ptitle')?.value||'').trim();
  const path  = (qs('#inp-ppath')?.value||'').trim();
  if (!path) return;
  if (await actions.createPage(path, title)) closeModal();
};

// ── AI Config Modal ─────────────────────────────────────────────────
// _MODELS 从 /api/model-config 动态加载（与 config.py 保持同步），本地 fallback 供 server 未启动时使用
let _MODELS = [
  { group:'火山引擎 · Doubao Seed', items:[
    { id:'doubao-seed-2-0-pro-260215',  provider:'volc',    label:'Doubao 2.0 Pro',      desc:'强推理·全模态', vision:true },
    { id:'doubao-seed-2-0-lite-260215', provider:'volc',    label:'Doubao 2.0 Lite',     desc:'速度/成本均衡' },
    { id:'doubao-seed-2-0-mini-260215', provider:'volc',    label:'Doubao 2.0 Mini',     desc:'极速·最经济' },
  ]},
  { group:'阿里百炼 · Qwen3.6', items:[
    { id:'qwen3.6-max-preview', provider:'bailian', label:'Qwen3.6 Max Preview', desc:'旗舰·超强推理' },
    { id:'qwen3.6-plus',        provider:'bailian', label:'Qwen3.6 Plus',        desc:'效果/速度均衡', vision:true },
    { id:'qwen3.6-flash',       provider:'bailian', label:'Qwen3.6 Flash',       desc:'极速低延迟' },
  ]},
];
// 从服务端拉取最新配置，刷新 _MODELS
(async () => {
  try {
    const d = await (await fetch('/api/model-config')).json();
    if (d.groups && d.groups.length) _MODELS = d.groups;
  } catch { /* 保持 fallback */ }
})();

// 方案B: 校验 storedId 是否仍在当前 _MODELS 中；若已被移除则 fallback 到第一个符合条件的选项
function _resolveModel(storedId, visionOnly = false) {
  if (!storedId) return '';
  for (const grp of _MODELS) {
    for (const m of grp.items) {
      if (visionOnly && !m.vision) continue;
      if (m.id === storedId) return storedId; // 仍有效，直接返回
    }
  }
  // 已失效 → fallback 到第一个可用选项
  for (const grp of _MODELS) {
    for (const m of grp.items) {
      if (visionOnly && !m.vision) continue;
      return m.id;
    }
  }
  return storedId;
}

function _modelSelectHtml(selId, curModel, visionOnly=false) {
  let opts = '<option value="">— 选择模型 —</option>';
  for (const grp of _MODELS) {
    opts += `<optgroup label="${esc(grp.group)}">`;
    for (const m of grp.items) {
      if (visionOnly && !m.vision) continue;
      const val = `${m.id}|${m.provider}`;
      const sel = m.id === curModel ? 'selected' : '';
      opts += `<option value="${esc(val)}" ${sel}>${esc(m.label)} — ${esc(m.desc)}</option>`;
    }
    opts += '</optgroup>';
  }
  return `<select class="form-select" id="${selId}">${opts}</select>`;
}

function showAIConfigModal() {
  if (!state.activeRepo) { toast('error','请先选择知识库'); return; }
  const c = state.aiConfig || {};
  const depth = c.compile_depth || 'standard';

  function cfgRow(label, selId, model, desc='', visionOnly=false) {
    return `<div class="ai-cfg-row">
      <div class="ai-cfg-label">${label}</div>
      <div>${_modelSelectHtml(selId, model, visionOnly)}</div>
      ${desc?`<div class="ai-cfg-hint">${desc}</div>`:''}
    </div>`;
  }

  showModal('AI 配置', `
    <div class="ai-cfg-panel">
      ${cfgRow('① Prism Agent','sel-agent',     _resolveModel(c.agent_model||'doubao-seed-2-0-pro-260215'),  '建议选最强，负责全局智能任务')}
      ${cfgRow('② 素材解析',  'sel-normalize', _resolveModel(c.normalize_model||'doubao-seed-2-0-pro-260215'), '文本提取与清洗')}
      ${cfgRow('③ 素材编译',  'sel-compile',   _resolveModel(c.compile_model||'doubao-seed-2-0-pro-260215'))}
      <div class="ai-cfg-row">
        <div class="ai-cfg-label">编译深度</div>
        <div class="depth-options">
          ${['basic','standard','deep'].map(d=>`
            <label class="radio-label">
              <input type="radio" name="rdepth" value="${d}"${depth===d?' checked':''}> 
              ${d==='basic'?'Basic — 仅提取结构':d==='standard'?'Standard — LLM结构化（推荐）':'Deep — 深度整合+交叉引用'}
            </label>`).join('')}
        </div>
      </div>
      ${cfgRow('④ 图片 OCR', 'sel-ocr',       _resolveModel(c.ocr_model||'qwen3.6-plus', true), '仅视觉模型', true)}
      <div class="ai-cfg-row ai-cfg-schema">
        <div class="ai-cfg-label">⑥ 向量索引</div>
        <div class="schema-page-card">
          <div class="schema-page-desc">
            ${icon('database',13)}
            <span>本地语义向量（ChromaDB），编译时自动更新。当前：<span id="vec-count-label">加载中…</span></span>
          </div>
          <!-- 向量模型选择器（probe 后动态渲染） -->
          <div id="embed-mode-selector" style="margin:8px 0 4px;display:none;">
            <div style="font-size:11.5px;color:#888;margin-bottom:6px;font-weight:500;">向量模型</div>
            <div id="embed-mode-options" style="display:flex;flex-direction:column;gap:5px;"></div>
            <div style="font-size:11px;color:#555;margin-top:5px;">⚠ 切换后需重建向量索引</div>
          </div>
          <!-- 不可用提示 -->
          <div id="embed-unavail-msg" style="font-size:11.5px;color:#f87171;margin:6px 0;display:none;">
            向量服务不可用，请配置 ARK 接入点或百炼 API Key
          </div>
          <div class="schema-page-actions">
            <button class="btn-xs btn-ai-gen" id="btn-reindex"
              onclick="window._reindexVector()">重建向量索引</button>
          </div>
        </div>
      </div>
      <div class="ai-cfg-row ai-cfg-schema">
        <div class="ai-cfg-label">⑦ Schema 文档</div>
        <div class="schema-page-card">
          <div class="schema-page-desc">
            ${icon('file-text',13)}
            <span>知识库规范、目录结构、AI 编译指令，统一存放在 <code>schema.md</code> 页面，由 Prism Agent 自动维护</span>
          </div>
          <div class="schema-page-actions">
            <button class="btn-xs btn-ai-gen" id="btn-gen-schema"
              onclick="generateSchemaPrompt()">AI 生成 / 更新</button>
            <button class="btn-xs"
              onclick="closeModal();actions.loadPage('pages/schema.md')">查看 Schema 页面</button>
          </div>
        </div>
      </div>
    </div>
    <div class="form-actions">
      <button class="btn btn-ghost" onclick="closeModal()">取消</button>
      <button class="btn btn-primary" onclick="_submitAIConfig()">保存配置</button>
    </div>`);

  // Populate vector index count + embedding availability asynchronously
  if (state.activeRepo) {
    api.vector.stats(state.activeRepo)
      .then(d => {
        const el = document.getElementById('vec-count-label');
        if (el) el.textContent = `已索引 ${d.indexed} 个页面`;
      })
      .catch(() => {
        const el = document.getElementById('vec-count-label');
        if (el) el.textContent = '无法读取';
      });

    // Probe embedding service and render mode selector
    const currentEmbedMode = c.embed_mode || 'ark';
    fetch('/wiki/api/embed/probe')
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        const selectorEl  = document.getElementById('embed-mode-selector');
        const optionsEl   = document.getElementById('embed-mode-options');
        const unavailEl   = document.getElementById('embed-unavail-msg');
        const btn         = document.getElementById('btn-reindex');
        if (!selectorEl || !optionsEl || !d) return;

        const anyAvail = d.ark || d.bailian;
        if (!anyAvail) {
          if (unavailEl) unavailEl.style.display = 'block';
          if (btn) { btn.disabled = true; btn.title = '向量服务不可用'; }
          return;
        }

        // Build radio options for available modes
        const options = [];
        if (d.ark) options.push({
          value: 'ark',
          label: `ARK 多模态向量`,
          sub:   `${d.ark_dims} 维 · doubao-embedding-vision`,
          color: '#4ade80',
        });
        if (d.bailian) options.push({
          value: 'bailian',
          label: `百炼向量`,
          sub:   `${d.bailian_dims} 维 · text-embedding-v3`,
          color: '#facc15',
        });

        optionsEl.innerHTML = options.map(o => `
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;padding:5px 8px;border-radius:6px;border:1px solid rgba(255,255,255,0.07);background:rgba(255,255,255,0.03);">
            <input type="radio" name="embed_mode" value="${o.value}"
              ${currentEmbedMode === o.value ? 'checked' : ''}
              style="accent-color:${o.color};width:14px;height:14px;flex-shrink:0;">
            <span style="display:flex;flex-direction:column;gap:1px;">
              <span style="font-size:12.5px;font-weight:500;display:flex;align-items:center;gap:5px;">
                <span style="width:6px;height:6px;border-radius:50%;background:${o.color};display:inline-block;"></span>
                ${o.label}
              </span>
              <span style="font-size:11px;color:#666;">${o.sub}</span>
            </span>
          </label>`).join('');

        selectorEl.style.display = 'block';
        if (btn) btn.disabled = false;
      })
      .catch(() => {
        const unavailEl = document.getElementById('embed-unavail-msg');
        if (unavailEl) { unavailEl.style.display = 'block'; unavailEl.textContent = '无法检测向量服务状态'; }
      });
  }
}

function _parseModelSelect(selId) {
  const val = (qs(`#${selId}`)?.value || '').split('|');
  return { model: val[0]||'', provider: val[1]||'volc' };
}

window._submitAIConfig = async function() {
  const agent     = _parseModelSelect('sel-agent');
  const normalize = _parseModelSelect('sel-normalize');
  const compile   = _parseModelSelect('sel-compile');
  const ocr       = _parseModelSelect('sel-ocr');
  const depth     = document.querySelector('input[name="rdepth"]:checked')?.value || 'standard';
  const embedMode = document.querySelector('input[name="embed_mode"]:checked')?.value || 'ark';
  await actions.saveAIConfig({
    agent_provider:     agent.provider,     agent_model:     agent.model,
    normalize_provider: normalize.provider, normalize_model: normalize.model,
    compile_provider:   compile.provider,   compile_model:   compile.model,
    compile_depth: depth,
    ocr_provider:       ocr.provider,       ocr_model:       ocr.model,
    embed_mode:         embedMode,
  });
};

window._reindexVector = async function() {
  if (!state.activeRepo) {
    toast('error', '请先选择一个知识库，再重建向量索引');
    return;
  }
  const btn = document.getElementById('btn-reindex');
  const lbl = document.getElementById('vec-count-label');
  if (btn) { btn.disabled = true; btn.textContent = '重建中…'; }
  if (lbl) lbl.textContent = '重建中…';
  try {
    const d = await api.vector.reindex(state.activeRepo);
    const modeTag = d.embed_mode === 'ark' ? '（ARK 向量）' : '（本地向量）';
    if (d.failed > 0) {
      if (lbl) lbl.textContent = `已索引 ${d.indexed} / ${d.total} 个页面`;
      toast('error',
        `向量索引部分失败：成功 ${d.indexed}，失败 ${d.failed} 个页面${modeTag}` +
        (d.errors && d.errors.length ? `\n首批失败：${d.errors.slice(0,3).join('、')}` : '')
      );
    } else {
      if (lbl) lbl.textContent = `已索引 ${d.indexed} 个页面`;
      toast('success', `向量索引重建完成，共 ${d.indexed} 个页面${modeTag}`);
    }
  } catch (e) {
    toast('error', '重建失败：' + e.message);
    if (lbl) lbl.textContent = '重建失败';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '重建向量索引'; }
  }
};

// ── Chat history persistence — keyed by immutable repo UUID ────────
// Using UUID (not repo name) ensures deletion + recreation never bleeds history.
const _AGENT_HISTORY_LIMIT = 200;

function _agentKey(repoId) { return repoId ? `pw_agent__${repoId}` : null; }

function _saveAgentHistory(repoId, messages) {
  // Primary: persist to repo .meta/agent_history.json on the server
  // This ensures history survives app reinstalls and is shared between web + macOS app
  if (state.activeRepo) {
    const toSave = messages.filter(m => !m.streaming).slice(-_AGENT_HISTORY_LIMIT);
    api.agentHistory.save(state.activeRepo, toSave).catch(() => {});
  }
}

function _loadAgentHistory(repoId) {
  // Legacy fallback — now primary load is via api.agentHistory.get() in selectRepo()
  return [];
}

function clearAgentChat() {
  if (!state.activeRepo) return;
  if (!confirm('清空本知识库的所有 Agent 对话记录？')) return;
  api.agentHistory.save(state.activeRepo, []).catch(() => {});
  set({ agentMessages: [] });
  renderAgentMessages();
}

function closeHdrSettings() {
  qs('#hdr-settings-dropdown')?.classList.remove('open');
}

// Recursively collect File objects from a FileSystemEntry (supports folder drops)
async function _collectFilesFromEntry(entry, depth = 0) {
  if (!entry) return [];
  if (entry.isFile) {
    return new Promise(resolve => entry.file(f => resolve([f]), () => resolve([])));
  }
  if (entry.isDirectory && depth < 5) {
    const reader = entry.createReader();
    const allEntries = [];
    // readEntries may return partial results; keep reading until empty
    await new Promise(resolve => {
      function read() {
        reader.readEntries(batch => {
          if (!batch.length) { resolve(); return; }
          allEntries.push(...batch);
          read();
        }, resolve);
      }
      read();
    });
    const nested = await Promise.all(allEntries.map(e => _collectFilesFromEntry(e, depth + 1)));
    return nested.flat();
  }
  return [];
}

// Schema page generation — calls backend to generate + save schema.md, then navigates to it
async function generateSchemaPrompt() {
  if (!state.activeRepo) return;
  const btn = qs('#btn-gen-schema');
  if (btn) { btn.disabled = true; btn.textContent = '生成中…'; }
  try {
    const d = await api.generateSchema(state.activeRepo);
    if (d.error) throw new Error(d.error);
    toast('success', 'Schema 页面已生成/更新');
    closeModal();
    // Navigate to schema.md
    await actions.loadPage('pages/schema.md');
    set({ activeView: 'wiki' });
  } catch(e) {
    toast('error', 'Schema 生成失败：' + (e.message || e));
  }
  if (btn) { btn.disabled = false; btn.textContent = 'AI 生成 / 更新'; }
}

window.actions               = actions;
window.closeModal            = closeModal;
window.showCreateRepoModal   = showCreateRepoModal;
window.showRepoSettingsModal = showRepoSettingsModal;
window.showAIConfigModal     = showAIConfigModal;
window.closeHdrSettings      = closeHdrSettings;
window.generateSchemaPrompt  = generateSchemaPrompt;
window.clearAgentChat        = clearAgentChat;

// ── Events ─────────────────────────────────────────────────────────
// ── Interrupted job helpers ────────────────────────────────────────

/**
 * Called on page leave (beforeunload / visibilitychange→hidden).
 * 1. Saves a snapshot of running jobs to localStorage (for quick banner on return).
 * 2. Fires keepalive cancel requests so the server stops the LLM calls immediately.
 */
function _interruptAllRunningJobs() {
  const repo = state.activeRepo;
  if (!repo) return;
  const running = (state.jobs || []).filter(j => j.status === 'running' || j.status === 'pending');
  if (!running.length) return;

  // 1. Persist snapshot so the banner can show even before server responds
  try {
    const snapshot = running.map(j => ({
      id: j.id, type: j.type,
      material: j.params?.material,
      progress: j.progress || 0,
      message: j.message || '',
    }));
    localStorage.setItem(`prism_int_${repo}`, JSON.stringify({ ts: Date.now(), jobs: snapshot }));
  } catch(_) {}

  // 2. Send interrupt-cancel requests using keepalive so they survive page unload
  for (const j of running) {
    try {
      fetch(
        `/wiki/api/repos/${encodeURIComponent(repo)}/compile/${j.id}/cancel`,
        {
          method:    'POST',
          headers:   { 'Content-Type': 'application/json' },
          body:      JSON.stringify({ interrupt: true }),
          keepalive: true,        // survives tab close / navigation
        }
      ).catch(() => {});
    } catch(_) {}
  }
}

function _loadDismissedInterrupted() {
  try {
    const raw = localStorage.getItem('prism_dismissed_interrupted') || '[]';
    return new Set(JSON.parse(raw));
  } catch(_) { return new Set(); }
}

function _saveDismissedInterrupted(set_) {
  try {
    const arr = [...set_].slice(-200);
    localStorage.setItem('prism_dismissed_interrupted', JSON.stringify(arr));
  } catch(_) {}
}

function renderInterruptedBanner() {
  const el = qs('#interrupted-banner');
  if (!el) return;
  const jobs = state.interruptedJobs || [];
  if (!jobs.length) { el.style.display = 'none'; return; }
  el.style.display = 'block';

  const cards = jobs.map(j => {
    // localStorage snapshot uses 'material' directly; server jobs use 'params.material'
    const matPath = j.params?.material || j.material || j.id;
    const fname   = matPath.split('/').pop();
    const ft    = _fileTypeInfo(fname);
    const isNormalize = j.type === 'normalize';
    const rerunLabel  = isNormalize ? '重新解析' : '重新编译';
    const rerunIcon   = isNormalize ? 'layers' : 'zap';
    const pct         = Math.round((j.progress || 0) * 100);
    const phase       = _phaseLabel(j.progress || 0);
    const lastMsg     = (j.logs || []).slice(-1)[0] || j.message || '';
    const cleanMsg    = lastMsg.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '');

    return `
      <div class="ib-card">
        <div class="ib-card-head">
          <div class="ib-ficon ${ft.color}">${icon(ft.icon, 13)}</div>
          <div class="ib-info">
            <span class="ib-fname">${esc(fname)}</span>
            <span class="ib-phase">${phase}${pct ? ' · ' + pct + '%' : ''}</span>
          </div>
          <button class="ib-rerun-btn" onclick="actions.rerunInterruptedJob('${j.id}')" title="${rerunLabel}">
            ${icon(rerunIcon, 11)} ${rerunLabel}
          </button>
          <button class="ib-dismiss-btn" onclick="actions.dismissInterruptedJob('${j.id}')" title="忽略">
            ${icon('x', 10)}
          </button>
        </div>
        ${cleanMsg ? `<div class="ib-last-msg">${esc(cleanMsg)}</div>` : ''}
      </div>`;
  }).join('');

  el.innerHTML = `
    <div class="ib-header">
      <span class="ib-title">${icon('zap-off', 13)} 上次任务被中断</span>
      <span class="ib-sub">接有中断的 ${jobs.length} 个任务未完成</span>
      <button class="ib-rerun-btn" onclick="${jobs.map(j=>`actions.rerunInterruptedJob('${j.id}')`).join(';')}" style="margin-right:4px">
        ${icon('refresh-cw', 11)} 全部重跑
      </button>
      <button class="ib-dismiss-all" onclick="${jobs.map(j=>`actions.dismissInterruptedJob('${j.id}')`).join(';')}">
        全部忽略
      </button>
      <button class="ib-close-btn" onclick="${jobs.map(j=>`actions.dismissInterruptedJob('${j.id}')`).join(';')}" title="关闭">
        ${icon('x', 13)}
      </button>
    </div>
    <div class="ib-cards">${cards}</div>`;
  lucide.createIcons({ nodes: [el] });
}

function setupEvents() {
  document.querySelectorAll('.nav-tab').forEach(t =>
    t.addEventListener('click', () => actions.setView(t.dataset.view)));

  // Interrupt running jobs before user leaves (keepalive cancel + localStorage snapshot)
  window.addEventListener('beforeunload', _interruptAllRunningJobs);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') _interruptAllRunningJobs();
  });

  const repoBtn = qs('#repo-select-btn');
  const repoDd  = qs('#repo-dropdown');
  repoBtn?.addEventListener('click', e => {
    e.stopPropagation();
    const open = repoDd.classList.toggle('open');
    if (open) renderRepoDropdown();
  });
  document.addEventListener('click', () => repoDd?.classList.remove('open'));
  repoDd?.addEventListener('click', e => e.stopPropagation());

  qs('#btn-new-repo')?.addEventListener('click', () => { repoDd?.classList.remove('open'); showCreateRepoModal(); });

  // Top-right settings icon
  const hdrSettingsBtn = qs('#btn-hdr-settings');
  const hdrSettingsDd  = qs('#hdr-settings-dropdown');
  hdrSettingsBtn?.addEventListener('click', e => {
    e.stopPropagation();
    hdrSettingsDd?.classList.toggle('open');
  });
  document.addEventListener('click', () => hdrSettingsDd?.classList.remove('open'));
  qs('#btn-new-page')?.addEventListener('click', showCreatePageModal);
  qs('#btn-edit')?.addEventListener('click',   () => state.pageData && set({ editMode:true, editContent:state.pageData.content }));
  qs('#btn-save')?.addEventListener('click',   () => actions.savePage());
  qs('#btn-cancel')?.addEventListener('click', () => set({ editMode:false, editContent:'' }));
  qs('#btn-delete')?.addEventListener('click', () => {
    if (state.activePage && confirm(`确定删除 ${state.activePage}？`)) actions.deletePage(state.activePage);
  });

  qs('#markdown-textarea')?.addEventListener('input', e => { state.editContent = e.target.value; });

  document.addEventListener('keydown', e => {
    if ((e.metaKey||e.ctrlKey) && e.key==='s') { e.preventDefault(); if(state.editMode) actions.savePage(); }
    if (e.key==='Escape') { closeModal(); if(state.editMode) set({editMode:false,editContent:''}); repoDd?.classList.remove('open'); }
  });

  let searchTimer;
  qs('#search-input')?.addEventListener('input', e => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    if (!q) { set({ searchResults:null }); return; }
    searchTimer = setTimeout(() => actions.doSearch(q), 280);
  });
  qs('#search-input')?.addEventListener('keydown', e => {
    if (e.key==='Escape') { e.target.value=''; set({ searchResults:null }); }
  });

  // ── Upload strip (replaces old upload-zone) ───────────────────────
  const uz          = qs('#mat-upload-strip') || qs('#upload-zone');
  const fileInput   = qs('#upload-file-input');
  const folderInput = qs('#upload-folder-input');

  qs('#btn-upload-files')?.addEventListener('click',  e => { e.stopPropagation(); fileInput?.click(); });
  qs('#btn-upload-folder')?.addEventListener('click', e => { e.stopPropagation(); folderInput?.click(); });

  fileInput?.addEventListener('change',  e => { actions.uploadFiles(e.target.files); e.target.value=''; });
  folderInput?.addEventListener('change', e => { actions.uploadFiles(e.target.files); e.target.value=''; });

  // Drag-and-drop onto the whole mat-layout (not just the strip)
  const matLayout = qs('.mat-layout') || uz;
  const _dropTarget = matLayout || uz;
  _dropTarget?.addEventListener('dragover', e => {
    e.preventDefault();
    uz?.classList.add('mat-strip-drag');
  });
  _dropTarget?.addEventListener('dragleave', e => {
    if (!_dropTarget.contains(e.relatedTarget)) uz?.classList.remove('mat-strip-drag');
  });
  _dropTarget?.addEventListener('drop', async e => {
    e.preventDefault();
    uz?.classList.remove('mat-strip-drag');
    const items = [...(e.dataTransfer.items || [])];
    if (items.length && items[0].webkitGetAsEntry) {
      const entries = items.map(i => i.webkitGetAsEntry()).filter(Boolean);
      const files   = (await Promise.all(entries.map(_collectFilesFromEntry))).flat();
      actions.uploadFiles(files);
    } else {
      actions.uploadFiles(e.dataTransfer.files);
    }
  });

  // Prism Agent input
  const agentInput = qs('#agent-input');
  qs('#btn-agent-send')?.addEventListener('click', () => sendAgentFromInput());
  agentInput?.addEventListener('keydown', e => {
    if (e.key==='Enter' && !e.shiftKey) { e.preventDefault(); sendAgentFromInput(); }
  });
  agentInput?.addEventListener('input', () => {
    agentInput.style.height='auto';
    agentInput.style.height=Math.min(agentInput.scrollHeight,120)+'px';
    _handleMentionInput(agentInput);
  });
  agentInput?.addEventListener('keydown', e => {
    if (e.key === 'Escape') _dismissMentionDropdown();
  });
  // Close mention dropdown on click outside
  document.addEventListener('click', e => {
    const dd = qs('#agent-mention-dropdown');
    if (dd && !dd.contains(e.target) && e.target !== agentInput) _dismissMentionDropdown();
  });

  qs('#btn-rebuild-graph')?.addEventListener('click', async () => {
    if (!state.activeRepo) return;
    const gd = await api.graph(state.activeRepo, true).catch(()=>null);
    if (gd) { set({ graphData:gd, graphRendered:false }); drawGraph(gd); }
  });

  qs('#modal-close')?.addEventListener('click', closeModal);
  qs('#modal-overlay')?.addEventListener('click', e => { if(e.target===e.currentTarget) closeModal(); });

  window.addEventListener('resize', () => {
    if (state.activeView==='graph' && state.graphData) {
      state.graphRendered = false; drawGraph(state.graphData);
    }
  });
}

function sendAgentFromInput() {
  const ai = qs('#agent-input');
  const q = (ai?.value||'').trim();
  if (!q) return;
  ai.value = ''; ai.style.height = 'auto';
  _dismissMentionDropdown();
  const pages = [..._mentionedPages];
  _mentionedPages = [];
  _renderMentionedChips();
  actions.sendAgentMessage(q, pages);
}

function renderRepoDropdown() {
  const list = qs('#repo-dropdown-list');
  if (!list) return;
  let html = state.repos.map(r => `
    <div class="repo-dropdown-item${r.name===state.activeRepo?' active':''}"
      onclick="actions.selectRepo('${esc(r.name)}');qs('#repo-dropdown').classList.remove('open')">
      ${icon('database',13)}<span>${esc(r.name)}</span>
    </div>`).join('');
  if (state.repos.length) html += `<div class="repo-dropdown-divider"></div>`;
  html += `<div class="repo-dropdown-action"
    onclick="qs('#repo-dropdown').classList.remove('open');showCreateRepoModal()">
    ${icon('plus',13)}<span>新建知识库</span></div>`;
  // Repo-specific actions now live in the top-right settings icon
  list.innerHTML = html;
  lucide.createIcons({ nodes:[list] });
}

// ── Utils ──────────────────────────────────────────────────────────
function qs(sel) { return document.querySelector(sel); }
window.qs = qs;

function icon(name, size=16, extra='') {
  return `<i data-lucide="${name}" style="width:${size}px;height:${size}px;display:inline-flex;align-items:center;justify-content:center" ${extra}></i>`;
}

// ── Upload progress overlay ────────────────────────────────────────
function _showUploadProgress(fraction, total, filename) {
  let bar = qs('#upload-progress-overlay');
  if (!bar) {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="upload-progress-overlay" class="upload-prog-overlay">
        <div class="upload-prog-box">
          <div class="upload-prog-label" id="upload-prog-label">上传中…</div>
          <div class="upload-prog-track"><div class="upload-prog-fill" id="upload-prog-fill"></div></div>
          <div class="upload-prog-sub" id="upload-prog-sub"></div>
        </div>
      </div>`);
    bar = qs('#upload-progress-overlay');
  }
  const pct = Math.round(fraction * 100);
  const fillEl = qs('#upload-prog-fill');
  if (fillEl) fillEl.style.width = pct + '%';
  const labelEl = qs('#upload-prog-label');
  if (labelEl) labelEl.textContent = `上传中… ${pct}%（共 ${total} 个文件）`;
  const subEl = qs('#upload-prog-sub');
  if (subEl && filename) subEl.textContent = filename;
}

function _hideUploadProgress() {
  const el = qs('#upload-progress-overlay');
  if (el) { el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }
}

function esc(s) {
  return String(s||'')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function fmtSize(b) {
  if (b < 1024) return b+' B';
  if (b < 1024*1024) return (b/1024).toFixed(1)+' KB';
  return (b/1024/1024).toFixed(1)+' MB';
}

function toast(type, msg) {
  const c = qs('#toast-container');
  if (!c) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type==='success'?'check-circle':'alert-circle',15)}<span>${esc(msg)}</span>`;
  c.appendChild(el);
  lucide.createIcons({ nodes:[el] });
  setTimeout(() => {
    el.style.transition = 'opacity 0.2s,transform 0.2s';
    el.style.opacity = '0'; el.style.transform = 'translateX(12px)';
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

// ── Parse capability modal ─────────────────────────────────────────

const _PARSE_CAPABILITY_MD = `
## PrismWiki 解析能力说明

> 标准化阶段将原始素材转换为 Markdown 文本，供后续 LLM 知识编译使用。
> PDF 解析采用三级诊断 + 三轨并发策略，自动适配文字型、图密型、扫描件等不同场景。

### 文档类格式

| 格式 | 层级 | 解析内容 | 表格 | 图片 |
|------|------|----------|------|------|
| **Markdown (.md)** | T0 | 全量保留，直接入库 | ✅ 原生支持 | ✅ 链接保留 |
| **纯文本 (.txt)** | T0 | 全量文本，自动分段 | — | — |
| **Word (.docx)** | T1 | 标题层级（H1-H4）、正文段落、列表项、合并单元格表格 | ✅ 转换为 Markdown 表格 | ⚠️ 图片内嵌不提取 |
| **Word (.doc)** | — | ⚠️ 旧版格式暂不支持，请在 Word 中另存为 .docx 后上传 | — | — |
| **PDF（文字型）** | T1 | 逐页智能提取：字号检测标题 + 表格识别 + 加粗文本 | ✅ 结构化表格 | ⚠️ 矢量图不提取 |
| **PDF（混合型）** | T1+ | 文字页直提，稀疏页（30-120字符）LLM格式化补全 | ✅ 结构化表格 | ⚠️ 部分图片页 OCR |
| **PDF（图密型）** | T2 | 元数据预判 + 每页图片覆盖率检测，全页多模态 OCR | ✅ OCR 识别 | ✅ 多模态 OCR |
| **PDF（扫描件）** | T3 | 无文字层，全页高清截图 + 多模态 OCR（含上下文辅助） | ✅ OCR 识别 | ✅ 多模态 OCR |
| **Excel (.xlsx/.xls)** | T1 | 所有 Sheet 的行列数据（最多 30 行）| ✅ 完整表格 | — |
| **CSV (.csv)** | T1 | 多编码自动检测（UTF-8 / GBK / GB18030），最多 50 行 | ✅ 完整表格 | — |
| **PowerPoint (.pptx)** | T1 | 逐页提取全部文本，字体大小推断标题层级 | — | ⚠️ 图片内嵌不提取 |
| **PowerPoint (.ppt)** | — | ⚠️ 旧版格式暂不支持，请另存为 .pptx 后上传 | — | — |
| **EPUB (.epub)** | T1 | 按目录（spine）顺序逐章提取 XHTML 正文，过滤标签 | — | — |
| **HTML (.html/.htm)** | T2 | 过滤 script/style 标签，提取全部可见正文 | — | — |

### PDF 智能分级策略

PrismWiki 对 PDF 进行三级诊断，自动确定最优处理路径：

1. **元数据预判**：读取 Creator / Producer 字段，识别 PowerPoint / Canva / Keynote / InDesign 等演示设计工具导出的图密型 PDF；扫描软件特征词触发扫描件模式
2. **页面方向检测**：横版页面占比 > 60% 视为演示/画册型，触发图密模式
3. **逐页字符密度**：≥ 120 字符 → 文字直提；30-120 字符 → LLM 格式化；< 30 字符 → 多模态 OCR

**三轨并发处理**（处理速度提升 3-6×）：
- **text\_direct**：本地直提，毫秒级，无 LLM 调用
- **text\_llm**：并发 ×6，LLM 格式化稀疏页文字（还原标题、列表结构）
- **image\_ocr**：并发 ×3，多模态 OCR，注入文档标题 + 前后页摘要作为上下文

### 图片类格式

| 格式 | 层级 | 解析方式 | 备注 |
|------|------|----------|------|
| **PNG / JPG / JPEG / WebP / GIF / BMP** | T3 | 多模态 LLM OCR，自动等比缩放至 30MP | 需配置多模态 LLM 模型 |
| **TIFF / TIF** | T3 | 多模态 LLM OCR，自动等比缩放至 30MP | 需配置多模态 LLM 模型 |

### 标题识别规则（Word 文档）

1. **样式优先**：Heading 1-6 / 标题 1-4 / Title / Subtitle → 自动映射为 H1-H4
2. **字号推断**：Normal 样式段落，字号 ≥ 18pt → H1；字号 ≥ 14pt 且行短 ≤ 40 字 → H4
3. **中文结构**：以"第X章"开头 → H2；"第X节 / 第X篇"开头 → H3
4. **枚举项**：以 (一)(二) 或 1. 2. 等开头 → 列表项

### 已知限制

- 营销画册 / PPT 导出型 PDF：需配置多模态 OCR 模型才能提取图片内文字
- 扫描件低分辨率（< 100 DPI）：OCR 识别率下降，建议源文件扫描 ≥ 150 DPI
- 图表（柱状图、折线图等）：OCR 仅提取可见数字标注，图表语义需人工核对
- 双栏排版 PDF：文字顺序可能错乱，建议核对 Processed 内容后再编译
- Word 合并单元格：水平合并自动去重；垂直合并（跨行）相同内容行会去重
- Word / PPT 图片内嵌部分不提取，建议单独上传图片文件
- Excel / CSV 中的图表不提取，仅提取数据表
- PPT 内嵌图片不提取；如需 OCR 识别演示图片，请将 PPT 另存为 PDF 后上传
- EPUB / HTML 不提取嵌入图片，仅提取文字内容
`;

window.showParseCapabilityModal = function() {
  const modal = document.getElementById('parse-capability-modal');
  const content = document.getElementById('parse-capability-content');
  if (!modal || !content) return;
  if (window.marked) {
    content.innerHTML = marked.parse(_PARSE_CAPABILITY_MD);
    // Apply table styles inline since it's rendered markdown
    content.querySelectorAll('table').forEach(t => {
      t.style.cssText = 'width:100%;border-collapse:collapse;font-size:12px;margin:12px 0';
    });
    content.querySelectorAll('th,td').forEach(c => {
      c.style.cssText = 'padding:6px 10px;border:1px solid var(--border);text-align:left;';
    });
    content.querySelectorAll('th').forEach(c => {
      c.style.background = 'rgba(255,255,255,0.06)';
      c.style.fontWeight = '600';
    });
  } else {
    content.innerHTML = `<pre style="white-space:pre-wrap;font-size:12px">${_PARSE_CAPABILITY_MD.trim()}</pre>`;
  }
  modal.classList.remove('hidden');
  lucide.createIcons({ nodes: [modal] });
};


// ── Sidebar resize ─────────────────────────────────────────────────
const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 280;
const SIDEBAR_LS_KEY = 'pw_sidebar_w';

function initSidebarResize() {
  const resizer = qs('#sidebar-resizer');
  const sidebar = resizer?.closest('.sidebar');
  if (!resizer || !sidebar) return;

  // Restore persisted width
  const saved = parseInt(localStorage.getItem(SIDEBAR_LS_KEY), 10);
  if (saved && saved >= SIDEBAR_MIN && saved <= SIDEBAR_MAX) {
    _setSidebarWidth(saved);
  }

  let startX = 0;
  let startW = 0;

  resizer.addEventListener('mousedown', e => {
    e.preventDefault();
    startX = e.clientX;
    startW = sidebar.getBoundingClientRect().width;
    resizer.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    function onMove(ev) {
      const delta = ev.clientX - startX;
      const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, startW + delta));
      _setSidebarWidth(w);
    }

    function onUp() {
      resizer.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      const w = parseInt(getComputedStyle(document.documentElement)
        .getPropertyValue('--sidebar-w'), 10);
      localStorage.setItem(SIDEBAR_LS_KEY, w);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    }

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

function _setSidebarWidth(px) {
  document.documentElement.style.setProperty('--sidebar-w', `${px}px`);
}


// ════════════════════════════════════════════════════════════════════
// ── 知识评测（集成在 Prism Agent 内）────────────────────────────────
// ════════════════════════════════════════════════════════════════════

const EVAL_API = (repo) => `/wiki/api/repos/${encodeURIComponent(repo)}/eval`;

/* ── State ── */
const evalState = {
  currentEvalId: null,
  items:         [],
  reviews:       {},
};

/* ── Panel phase switcher ── */
function _aepShow(phase) {
  ['generating','review','applying'].forEach(p => {
    const el = qs(`#aep-${p}`);
    if (el) el.style.display = (p === phase) ? '' : 'none';
  });
  const panel = qs('#agent-eval-panel');
  if (panel) panel.style.display = phase ? '' : 'none';
  // Disable generate button while busy
  const btn = qs('#btn-agent-eval');
  if (btn) btn.disabled = (phase === 'generating' || phase === 'applying');
}

/* ── API helpers ── */
async function evalFetch(path, opts = {}) {
  const resp = await fetch(path, {
    headers: {'Content-Type': 'application/json'},
    ...opts,
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function evalSSE(url, onEvent, body = null) {
  const opts = body
    ? {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body)}
    : {method:'POST', headers:{'Content-Type':'application/json'}};
  const resp = await fetch(url, opts);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    buf += decoder.decode(value, {stream: true});
    const parts = buf.split('\n\n');
    buf = parts.pop();
    for (const part of parts) {
      if (!part.startsWith('data:')) continue;
      try {
        const ev = JSON.parse(part.slice(5).trim());
        onEvent(ev);
      } catch {}
    }
  }
}

/* ── Actions ── */
const evalActions = {

  /* Called when switching to Agent tab */
  onViewOpen() { this._refreshBadge(); },

  async _refreshBadge() {
    if (!state.activeRepo) return;
    try {
      const hist = await evalFetch(`${EVAL_API(state.activeRepo)}/history`);
      const trend = hist.trend || [];
      const badge = qs('#agent-eval-badge');
      if (!badge) return;
      // Hide badge when no data or single zero-accuracy entry (no reviews done yet)
      if (!trend.length || (trend.length === 1 && trend[0].accuracy === 0)) {
        badge.style.display = 'none'; return;
      }
      const latest = trend[trend.length - 1].accuracy;
      // Trend arrow
      let arrow = '';
      if (trend.length >= 2) {
        const prev = trend[trend.length - 2].accuracy;
        arrow = latest > prev ? ' ↑' : latest < prev ? ' ↓' : '';
      }
      badge.textContent = latest + '%' + arrow;
      badge.className = 'agent-eval-badge ' + (
        latest >= 70 ? 'aeb-good' : latest >= 50 ? 'aeb-warn' : 'aeb-bad'
      );
      badge.style.display = '';
    } catch {}
  },

  /* Entry: post user message to chat, then run generation */
  openInAgent() {
    if (!state.activeRepo) { showToast('请先选择知识库', 'error'); return; }
    // Push a user message so it looks like a conversation intent
    const msgs = [...(state.agentMessages || [])];
    msgs.push({ role: 'user', content: '帮我生成一份评测集（10条）' });
    set({ agentMessages: msgs });
    renderAgentMessages();
    // Start generation — generate() will re-scroll after panel layout settles
    this.generate();
  },

  closePanel() {
    _aepShow(null);
    const btn = qs('#btn-agent-eval');
    if (btn) btn.disabled = false;
  },

  async generate() {
    if (!state.activeRepo) { showToast('请先选择知识库', 'error'); return; }
    evalState.items   = [];
    evalState.reviews = {};
    evalState.currentEvalId = null;
    _aepShow('generating');

    // After panel appears the messages area shrinks; re-scroll so the
    // user message we just added is still visible at the bottom.
    requestAnimationFrame(() => {
      const msgsEl = qs('#agent-messages');
      if (msgsEl) msgsEl.scrollTop = msgsEl.scrollHeight;
    });

    const status       = qs('#aep-gen-status');
    const fill         = qs('#aep-progress-fill');
    const streamWrap   = qs('#aep-stream-wrap');
    const streamOutput = qs('#aep-stream-output');
    if (streamOutput) streamOutput.innerHTML = '';
    if (streamWrap)   streamWrap.style.display = 'none';
    if (fill)         fill.style.width = '0';

    let streamBuf = '';

    const flushStream = () => {
      const last = streamOutput?.querySelector('.eval-stream-block:last-child');
      if (last) last.classList.add('done');
      streamBuf = '';
    };

    try {
      await evalSSE(`${EVAL_API(state.activeRepo)}/generate`, (ev) => {
        if (ev.heartbeat) return;

        if (ev.type === 'start') {
          evalState.currentEvalId = ev.eval_id;
          if (status) status.textContent = ev.message || '生成中…';

        } else if (ev.type === 'strategy') {
          flushStream();
          if (status) status.textContent = ev.message;
          if (streamWrap) streamWrap.style.display = '';
          if (streamOutput) {
            const block = document.createElement('div');
            block.className = 'eval-stream-block';
            block.dataset.strategy = ev.strategy;
            block.innerHTML = `<span class="eval-stream-strat">${ev.label}</span>`
              + `<span class="eval-stream-text" id="aep-st-${ev.strategy}"></span>`
              + `<span class="eval-stream-cursor">▌</span>`;
            streamOutput.appendChild(block);
            streamOutput.scrollTop = streamOutput.scrollHeight;
          }
          streamBuf = '';

        } else if (ev.type === 'llm_token') {
          streamBuf += ev.token;
          const el = qs(`#aep-st-${ev.strategy}`);
          if (el) el.textContent = streamBuf;
          if (streamOutput) streamOutput.scrollTop = streamOutput.scrollHeight;

        } else if (ev.type === 'item') {
          const block = streamOutput?.querySelector(`.eval-stream-block[data-strategy="${ev.item.strategy}"]`);
          if (block) {
            block.querySelector('.eval-stream-cursor')?.remove();
            const q = document.createElement('div');
            q.className = 'eval-stream-qa';
            q.textContent = `Q: ${ev.item.question.slice(0, 90)}${ev.item.question.length > 90 ? '…' : ''}`;
            block.appendChild(q);
          }
          evalState.items.push(ev.item);
          if (fill) fill.style.width = (ev.progress * 100) + '%';
          if (status) status.textContent = ev.message;

        } else if (ev.type === 'warning') {
          flushStream();
        } else if (ev.type === 'done') {
          flushStream();
          evalState.currentEvalId = ev.eval_id || evalState.currentEvalId;
          if (fill) fill.style.width = '100%';
          if (status) status.textContent = ev.message;
          streamOutput?.querySelectorAll('.eval-stream-cursor').forEach(c => c.remove());
          streamOutput?.querySelectorAll('.eval-stream-block').forEach(b => b.classList.add('done'));
        }
      }, {n_questions: 10});

      if (evalState.items.length === 0) {
        showToast('未能生成评测条目，请确认知识库有内容', 'error');
        _aepShow(null);
        return;
      }
      // Close generating panel, push eval message to chat history
      _aepShow(null);
      const evalMsg = {
        role:      'eval',
        evalId:    evalState.currentEvalId,
        status:    'review',          // review | applying | applied
        items:     evalState.items,
        reviews:   {},
        createdAt: new Date().toISOString(),
        result:    null,
      };
      const msgs = [...(state.agentMessages || [])];
      msgs.push(evalMsg);
      set({ agentMessages: msgs });
      _saveAgentHistory(state.activeRepoId, msgs);
      renderAgentMessages();
      requestAnimationFrame(() => {
        const msgsEl = qs('#agent-messages');
        if (msgsEl) msgsEl.scrollTop = msgsEl.scrollHeight;
      });
    } catch (e) {
      showToast('生成失败：' + e.message, 'error');
      _aepShow(null);
    }
  },

  toggleCard(itemId) {
    const card = qs(`#eval-card-${itemId}`);
    if (!card) return;
    const body    = card.querySelector('.eval-card-body');
    const chevron = card.querySelector('.eval-card-chevron');
    const isOpen  = card.dataset.open === '1';
    if (isOpen) {
      body.style.display    = 'none';
      card.dataset.open     = '0';
      card.classList.remove('open');
      if (chevron) chevron.style.transform = '';
    } else {
      body.style.display    = '';
      card.dataset.open     = '1';
      card.classList.add('open');
      if (chevron) chevron.style.transform = 'rotate(90deg)';
    }
  },

  _renderReviewCards() {
    const container = qs('#aep-cards');
    if (!container) return;
    container.innerHTML = '';

    evalState.items.forEach((item, idx) => {
      const stratLabel = {coverage:'覆盖测试', gap:'空白探测', boundary:'边界测试'}[item.strategy] || item.strategy || '通用';
      const q = item.question || `问题 ${idx + 1}（生成中…）`;
      const a = item.answer   || '（暂无回答）';
      const preview = q.length > 58 ? q.slice(0, 58) + '…' : q;

      const card = document.createElement('div');
      card.className = 'eval-card';
      card.id        = `eval-card-${item.id}`;
      card.dataset.open = (idx === 0) ? '1' : '0';   // first card auto-expanded

      const sources = (item.source_pages || []).map(p =>
        `<span class="eval-source-tag">${_escHtml(p.split('/').pop().replace('.md',''))}</span>`
      ).join('');

      card.innerHTML = `
        <div class="eval-card-row" onclick="evalActions.toggleCard('${item.id}')">
          <svg class="eval-card-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"
               style="width:12px;height:12px;flex-shrink:0;transition:transform .15s;${idx===0?'transform:rotate(90deg)':''}">
            <polyline points="6 3 11 8 6 13"/>
          </svg>
          <span class="eval-card-num">${String(idx + 1).padStart(2, '0')}</span>
          <span class="eval-card-strat">${_escHtml(stratLabel)}</span>
          <span class="eval-card-row-preview">${_escHtml(preview)}</span>
          <span class="eval-card-review-badge" id="badge-${item.id}"></span>
        </div>
        <div class="eval-card-body" style="${idx === 0 ? '' : 'display:none'}">
          <div class="eval-card-q">${_escHtml(q)}</div>
          <div class="eval-card-answer">
            <div class="eval-card-answer-label">Prism Agent 回答</div>
            <div class="eval-card-answer-text">${_escHtml(a)}</div>
          </div>
          ${sources ? `<div class="eval-card-sources">${sources}</div>` : ''}
          <div class="eval-card-actions">
            <button class="eval-btn eval-btn-correct" onclick="evalActions.review('${item.id}','correct',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" style="width:12px;height:12px"><polyline points="2 8 6 12 14 4"/></svg> 正确
            </button>
            <button class="eval-btn eval-btn-wrong" onclick="evalActions.review('${item.id}','wrong',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" style="width:12px;height:12px"><line x1="3" y1="3" x2="13" y2="13"/><line x1="13" y1="3" x2="3" y2="13"/></svg> 错误
            </button>
            <button class="eval-btn eval-btn-partial" onclick="evalActions.review('${item.id}','partial',this)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" style="width:12px;height:12px"><path d="M3 8h10M8 3l2 5-2 5"/></svg> 部分正确
            </button>
          </div>
          <div class="eval-correction-wrap hidden" id="corr-${item.id}">
            <textarea class="eval-correction-input" id="corr-input-${item.id}"
              placeholder="请补充正确答案（写入知识库时会参考此内容）" rows="2"></textarea>
          </div>
        </div>
      `;
      container.appendChild(card);
    });

    this._updateReviewCount();
  },

  review(itemId, verdict, btn) {
    evalState.reviews[itemId] = evalState.reviews[itemId] || {};
    evalState.reviews[itemId].review = verdict;

    // Update card visual state
    const card = qs(`#eval-card-${itemId}`);
    if (card) {
      card.querySelectorAll('.eval-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      card.dataset.review = verdict;
    }

    // Show/hide correction field
    const corrWrap = qs(`#corr-${itemId}`);
    if (corrWrap) corrWrap.classList.toggle('hidden', verdict === 'correct');

    // Badge on collapsed header
    const badge = qs(`#badge-${itemId}`);
    if (badge) {
      badge.textContent = {correct:'✓ 正确', wrong:'✗ 错误', partial:'~ 部分'}[verdict] || '';
      badge.className = `eval-card-review-badge eval-badge-${verdict}`;
    }

    this._updateReviewCount();

    // Auto-advance: if correct (no correction needed), collapse this card and expand next
    if (verdict === 'correct') {
      const idx = evalState.items.findIndex(i => i.id === itemId);
      this.toggleCard(itemId);                         // collapse current
      const next = evalState.items[idx + 1];
      if (next) {
        const nextCard = qs(`#eval-card-${next.id}`);
        if (nextCard && nextCard.dataset.open !== '1') {
          this.toggleCard(next.id);                    // expand next
          nextCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    }
  },

  selectAll(verdict) {
    const allMarked = evalState.items.length > 0
      && evalState.items.every(item => evalState.reviews[item.id]?.review === verdict);

    if (allMarked) {
      // Toggle OFF: clear all reviews
      evalState.items.forEach(item => {
        delete evalState.reviews[item.id];
        const card = qs(`#eval-card-${item.id}`);
        if (card) {
          card.querySelectorAll('.eval-btn').forEach(b => b.classList.remove('active'));
          delete card.dataset.review;
        }
        const badge2 = qs(`#badge-${item.id}`);
        if (badge2) { badge2.textContent = ''; badge2.className = 'eval-card-review-badge'; }
        const corrWrap = qs(`#corr-${item.id}`);
        if (corrWrap) corrWrap.classList.add('hidden');
      });
      this._updateReviewCount();
      this._syncSelectAllBtn(verdict, false);
    } else {
      evalState.items.forEach(item => {
        const btn = qs(`#eval-card-${item.id} .eval-btn-${verdict}`);
        if (btn) this.review(item.id, verdict, btn);
      });
      this._syncSelectAllBtn(verdict, true);
    }
  },

  _syncSelectAllBtn(verdict, selected) {
    // Update the "全选正确" button label
    const bar = qs('.aep-review-bar-right');
    if (!bar) return;
    const btn = bar.querySelector(`[onclick="evalActions.selectAll('${verdict}')"]`);
    if (!btn) return;
    btn.textContent = selected ? '取消全选' : '全选正确';
  },

  _updateReviewCount() {
    const done  = Object.keys(evalState.reviews).filter(id => evalState.reviews[id].review).length;
    const total = evalState.items.length;
    const count = qs('#aep-review-count');
    if (count) count.textContent = `已评审 ${done} / ${total}`;
    const applyBtn = qs('#aep-btn-apply');
    if (applyBtn) {
      applyBtn.disabled = (done < total);
      applyBtn.title = done < total ? `请完成全部 ${total} 条评审后再提交` : '';
    }
  },

  async apply() {
    if (!evalState.currentEvalId) return;

    // Collect corrections from textareas
    evalState.items.forEach(item => {
      const ta = qs(`#corr-input-${item.id}`);
      if (ta && ta.value.trim()) {
        evalState.reviews[item.id] = evalState.reviews[item.id] || {};
        evalState.reviews[item.id].correction = ta.value.trim();
      }
    });

    // Build reviews array
    const reviews = evalState.items
      .filter(item => evalState.reviews[item.id]?.review)
      .map(item => ({
        id:         item.id,
        review:     evalState.reviews[item.id].review,
        correction: evalState.reviews[item.id].correction || null,
      }));

    if (reviews.length < evalState.items.length) {
      showToast(`请完成全部 ${evalState.items.length} 条评审后再提交`, 'warning');
      return;
    }

    _aepShow('applying');
    const applyLog    = qs('#aep-apply-log');
    const applyStatus = qs('#aep-apply-status');
    if (applyLog) applyLog.innerHTML = '';

    const addLog = (text, cls='') => {
      if (!applyLog) return;
      const d = document.createElement('div');
      d.className = 'eval-gen-log-line' + (cls ? ' '+cls : '');
      d.textContent = text;
      applyLog.appendChild(d);
    };

    try {
      // 1. Submit reviews
      addLog('提交评审结果…');
      await evalFetch(
        `${EVAL_API(state.activeRepo)}/${evalState.currentEvalId}/review`,
        {method:'POST', body: JSON.stringify({reviews})}
      );

      // 2. Apply (SSE)
      addLog('写入知识库…');
      let result = null;
      await evalSSE(
        `${EVAL_API(state.activeRepo)}/${evalState.currentEvalId}/apply`,
        (ev) => {
          if (ev.type === 'start')    { if (applyStatus) applyStatus.textContent = ev.message; }
          if (ev.type === 'progress') { addLog(ev.message); }
          if (ev.type === 'done')     { result = ev.result; }
          if (ev.type === 'error')    { addLog('✕ ' + ev.message, 'log-error'); }
        }
      );

      // 3. Close panel and post summary message to Agent chat
      _aepShow(null);
      this._refreshBadge();
      this._postSummaryMessage(result, reviews);

      // Reload wiki pages list in background
      if (state.activeRepo) actions.loadPages().catch(() => {});
    } catch(e) {
      showToast('写入失败：' + e.message, 'error');
      _aepShow('review');
    }
  },

  _postSummaryMessage(result, reviews) {
    const correct  = reviews.filter(r => r.review === 'correct').length;
    const partial  = reviews.filter(r => r.review === 'partial').length;
    const wrong    = reviews.filter(r => r.review === 'wrong').length;
    const total    = reviews.length;
    const accuracy = total > 0 ? Math.round(correct / total * 100) : 0;

    const lines = [
      `**评测完成 · 本轮准确率 ${accuracy}%**`,
      ``,
      `- 正确 ${correct} 条 → 已写入 FAQ 知识页`,
      partial ? `- 部分正确 ${partial} 条 → 已写入并标注` : null,
      wrong   ? `- 错误 ${wrong} 条 → 已追加修正到来源页` : null,
      result  ? `- 共写入 ${result.total_written} 页，修正 ${result.total_corrected} 页` : null,
      ``,
      `eval_summary.md 已更新，下次对话我会优先加强薄弱领域。`,
    ].filter(l => l !== null).join('\n');

    // Append as agent message (reuse existing render path)
    const msgs = [...(state.agentMessages || [])];
    msgs.push({ role: 'assistant', content: lines, streaming: false });
    set({ agentMessages: msgs });
    renderAgentMessages();
    if (state.activeRepo) _saveAgentHistory(state.activeRepoId, msgs);
  },

};

function _escHtml(str) {
  return (str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}


// ── Bootstrap ──────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  const loadingEl    = document.getElementById('app-loading');
  const loadingText  = document.getElementById('al-status-text');

  const setLoadingStatus = (text) => {
    if (loadingText) loadingText.textContent = text;
  };
  const hideLoading = () => {
    if (!loadingEl) return;
    loadingEl.classList.add('al-fade-out');
    setTimeout(() => loadingEl.classList.add('al-hidden'), 380);
  };

  setLoadingStatus('正在初始化…');
  if (window.marked) marked.setOptions({ gfm:true, breaks:true });
  setupEvents();
  initSidebarResize();
  lucide.createIcons();

  setLoadingStatus('正在加载知识库…');
  await actions.init();

  setLoadingStatus('渲染中…');
  render();
  lucide.createIcons();

  // 初始化完成，淡出 loading overlay
  hideLoading();
});
