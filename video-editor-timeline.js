/* ============================================================
 * 视频编辑器 — 时间轴核心
 * ------------------------------------------------------------
 * 数据模型：
 *   bin[]     素材箱里的源视频（不参与合成，只是候选）
 *   seq[]     序列，每个元素是一个片段，有自己的入点/出点/参数
 *
 * 时间轴是「顺序排列」的：片段首尾相接，gap 表示与上一段之间的黑场。
 * 不做任意绝对定位，因为后端合成也是按顺序走，两者必须一致。
 * ============================================================ */
(function () {
  'use strict';

  const HANDOFF_KEY = 'bluebox_video_editor_input';
  /* 当前已加载素材的时间戳（payload.createdAt）。
     用于判断主页是否又送来了新的一批视频 —— 窗口被复用时页面不会
     重新加载，只能靠比对这个时间戳来发现「素材变了」。 */
  let _handoffStamp = 0;
  const PROXY_BASE = 'http://127.0.0.1:8192';

  const $ = (id) => document.getElementById(id);

  /* ============================================================
   *  ★ 画布缩放：全局兜底监听
   * ------------------------------------------------------------
   * 直接绑在 document 上，用事件委托找 #vePreviewZoomBtn。
   * 这样不依赖 initPreviewZoom 是否成功执行、
   * 也不怕预览区内容被反复重建。启动即生效。
   * ============================================================ */
  document.addEventListener('click', function (ev) {
    const t = ev.target;
    const btn = (t && t.closest) ? t.closest('#vePreviewZoomBtn') : null;
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    try {
      const wrap = document.getElementById('vePreview');
      if (!wrap) return;
      const isActual = wrap.classList.contains('actual-size');
      /* 让模块内状态与实际 class 保持一致 */
      _previewZoomMode = isActual ? 'actual' : 'fit';
      if (isActual) {
        wrap.classList.remove('actual-size');
        btn.classList.remove('active');
        btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="1"/><path d="M3 9V3h6"/><path d="M21 15v6h-6"/></svg>';
        btn.title = '当前：适应窗口 — 点击切到原始像素（100%）';
      } else {
        wrap.classList.add('actual-size');
        btn.classList.add('active');
        btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 15h18"/><path d="M8 12v6"/></svg>';
        btn.title = '当前：原始像素（100%）— 点击切回适应窗口';
        wrap.scrollTop = 0;
        wrap.scrollLeft = 0;
      }
    } catch (err) {
      console.error('[zoom] 切换失败:', err);
    }
  }, true);   // capture 阶段，优先级最高

  const state = {
    bin: [],            // { id, url, blobUrl, name, duration, width, height, hasFile }
    seq: [],            // { uid, srcId, in, out, gap, speed, brightness, contrast, ... }
    selectedUid: null,
    selectedBinId: null,   // 素材箱里被点选的素材 id
    scrubbing: false,   // 正在拖动播放头（拖拽时走合并 seek，避开解码器过载）
    scrubbingApplied: false,   // 拖动时预览停在「已应用」模式（该模式不做跟随滚动）
    pxPerSec: 80,
    playhead: 0,        // 秒
    playing: false,
    rafId: null,
    lastTs: 0,
    playStart: 0,       // 播放起点（秒）
    currentVideo: null, // 当前正在预览的 <video>
    currentSrcId: null,   // 当前预览片源 id（用于判断是否换片）
    pendingSeek: null,    // 换片后待执行的一次性 seek
    lastSeek: -1,
    uploadedToken: {},  // srcId -> token
    lastUrl: null,
    appliedUrl: null,    // 「应用」后的结果地址；非空时预览直接播它
    applying: false,
    previewMode: 'timeline',  // timeline | applied
    appliedDuration: null,
    undoStack: [],       // 撤销快照栈
    redoStack: [],       // 重做快照栈
    previewVolume: 1.0,  // 预览音量（0~1）
    previewMuted: false, // 预览是否静音
    busy: false,
  };

  let uidCounter = 1;
  const nextUid = () => 'c' + (uidCounter++);

  /* ============================================================
   *  IndexedDB：取回上传的视频文件
   * ============================================================ */
  function getVideoFromDB(videoId) {
    return new Promise(function (resolve) {
      try {
        const req = indexedDB.open('MaskEditorDB', 1);
        req.onupgradeneeded = function (e) {
          const db = e.target.result;
          if (!db.objectStoreNames.contains('images')) {
            db.createObjectStore('images', { keyPath: 'id' });
          }
        };
        req.onerror = function () { resolve(null); };
        req.onsuccess = function (e) {
          const db = e.target.result;
          try {
            const tx = db.transaction('images', 'readonly');
            const g = tx.objectStore('images').get(videoId);
            g.onsuccess = function () {
              const rec = g.result;
              db.close();
              resolve(rec && rec.data ? rec.data : null);
            };
            g.onerror = function () { db.close(); resolve(null); };
          } catch (err) { db.close(); resolve(null); }
        };
      } catch (err) { resolve(null); }
    });
  }

  /* ============================================================
   *  工具
   * ============================================================ */
  function fmt(t) {
    if (!isFinite(t) || t < 0) t = 0;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return String(m).padStart(2, '0') + ':' + s.toFixed(2).padStart(5, '0');
  }

  function toast(msg, type) {
    const el = $('veToast');
    el.textContent = msg;
    el.style.color = type === 'error' ? '#ff6b6b' : (type === 'ok' ? '#4ade80' : '#e8e8e8');
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function setStatus(msg, cls) {
    const el = $('veStatus');
    if (!el) return;
    el.textContent = msg;
    el.className = 've-status' + (cls ? ' ' + cls : '');
  }

  function clipDuration(c) {
    const raw = Math.max(0.04, (c.out - c.in) / (c.speed || 1));
    return raw;
  }

  /** 序列总时长（含空隙） */
  function seqDuration() {
    let t = 0;
    for (const c of state.seq) t += (c.gap || 0) + clipDuration(c);
    return t;
  }

  /** 每个片段在时间轴上的起始时间 */
  function clipStarts() {
    const out = [];
    let t = 0;
    for (const c of state.seq) {
      t += (c.gap || 0);
      out.push(t);
      t += clipDuration(c);
    }
    return out;
  }

  function srcById(id) {
    return state.bin.find(b => b.id === id) || null;
  }

  /* ============================================================
   *  实时滤镜预览
   * ------------------------------------------------------------
   * 调亮度/对比度/饱和度时，直接给预览元素加 CSS filter，
   * 立刻看到效果 —— 不用等「应用」重新合成。
   *
   * 映射关系（与后端处理参数对齐）：
   *   brightness -0.5~0.5  →  CSS brightness 0.5~1.5
   *   contrast    0.5~2.0  →  CSS contrast   0.5~2.0
   *   saturation  0~2.0    →  CSS saturate   0~2.0
   *
   * 注意：这只是【近似预览】，最终以「应用」后的合成结果为准。
   * ============================================================ */
  function clipFilterStyle(c) {
    if (!c) return '';
    const bri = 1 + (Number(c.brightness) || 0);          // -0.5~0.5 → 0.5~1.5
    const con = (c.contrast === undefined || c.contrast === null) ? 1 : Number(c.contrast);
    const sat = (c.saturation === undefined || c.saturation === null) ? 1 : Number(c.saturation);

    const parts = [];
    if (Math.abs(bri - 1) > 0.001) parts.push('brightness(' + bri.toFixed(2) + ')');
    if (Math.abs(con - 1) > 0.001) parts.push('contrast(' + con.toFixed(2) + ')');
    if (Math.abs(sat - 1) > 0.001) parts.push('saturate(' + sat.toFixed(2) + ')');

    /* 预设滤镜：用近似的 CSS 效果示意 */
    const pre = String(c.preset || 'none').toLowerCase();
    if (pre !== 'none' && pre !== '') {
      if (pre.includes('gray') || pre.includes('mono')) parts.push('grayscale(1)');
      else if (pre.includes('sepia')) parts.push('sepia(0.85)');
      else if (pre.includes('warm')) parts.push('sepia(0.32) saturate(1.25)');
      else if (pre.includes('cool')) parts.push('hue-rotate(-12deg) saturate(1.1)');
      else if (pre.includes('vivid')) parts.push('saturate(1.55) contrast(1.08)');
      else if (pre.includes('fade')) parts.push('contrast(0.82) brightness(1.08)');
      else parts.push('contrast(1.1)');   // 兜底：轻微增强
    }

    return parts.join(' ');
  }

  /** 上一次写进预览元素的滤镜值，用来避免重复写入 */
  let _lastAppliedFilter = null;

  /** 把当前选中片段的滤镜应用到预览元素（仅当预览的就是该片段） */
  function applyLiveFilter() {
    const wrap = $('vePreview');
    if (!wrap) return;

    /* 预览区里可能是 <video>（视频）也可能是 <img>（图片素材） */
    const el = state.currentVideo || wrap.querySelector('video, img');
    if (!el) return;

    const c = selectedClip();
    let want = '';
    /* 只有「预览的正是这个片段」时才应用，避免张冠李戴 */
    if (c && c.srcId === state.currentSrcId) want = clipFilterStyle(c);

    /* ★ 值没变就不写。
       ------------------------------------------------------------
       本函数在拖动播放头时被高频调用，而写入 style.filter 会让
       <video> 的合成层失效并强制走滤镜渲染路径（通常还是软件合成），
       是拖动掉帧的帮凶。滤镜只跟选中片段有关、跟播放头无关，
       所以同值直接跳过。 */
    if (want === _lastAppliedFilter) return;
    _lastAppliedFilter = want;
    el.style.filter = want;
  }

  /** 清除预览上的滤镜（切走/停止时用） */
  function clearLiveFilter() {
    const v = state.currentVideo;
    if (v) v.style.filter = '';
    _lastAppliedFilter = null;
  }

  /** 选中片段 */
  function selectedClip() {
    return state.seq.find(c => c.uid === state.selectedUid) || null;
  }

  /* ============================================================
   *  读取主页传来的素材
   * ============================================================ */
  async function loadInput() {
    let payload = null;
    try {
      const raw = sessionStorage.getItem(HANDOFF_KEY);
      if (raw) payload = JSON.parse(raw);
    } catch (e) { }
    if (!payload || !payload.items || payload.items.length === 0) {
      $('veSubtitle').textContent = '没有收到视频';
      return false;
    }

    /* 记下这批素材的时间戳，window.focus 时用它判断有没有新素材 */
    if (payload.createdAt) _handoffStamp = payload.createdAt;

    const failed = [];
    for (const it of payload.items) {
      let srcUrl = it.url;
      let blobUrl = null;
      let hasFile = false;

      if (it.videoId) {
        const file = await getVideoFromDB(it.videoId);
        if (file) {
          blobUrl = URL.createObjectURL(file);
          srcUrl = blobUrl;
          hasFile = true;
        } else {
          failed.push(it.name || it.videoId);
          continue;
        }
      }

      const item = {
        id: 'src' + (uidCounter++),
        url: srcUrl,
        blobUrl: blobUrl,
        hasFile: hasFile,
        name: it.name || '视频',
        duration: it.duration || 0,
        width: it.width || 0,
        height: it.height || 0,
      };

      // 时长/尺寸缺失时补读
      if (!item.duration && window.VideoMode) {
        try {
          const m = await window.VideoMode.loadVideoMeta(srcUrl);
          if (m) {
            item.duration = m.duration || 0;
            item.width = m.w || 0;
            item.height = m.h || 0;
          }
        } catch (e) { }
      }
      state.bin.push(item);
      /* 后台生成「预览友好版」：关键帧加密到 0.5 秒 */
      startProxyOptimize(item);
    }

    if (failed.length > 0) {
      $('veSubtitle').textContent = failed.length + ' 个视频读取失败';
      return state.bin.length > 0;
    }
    $('veSubtitle').textContent = state.bin.length + ' 个素材 · 拖到时间轴开始剪辑';
    return state.bin.length > 0;
  }

  /* ============================================================
   *  素材箱渲染
   * ============================================================ */
  /* ============================================================
   *  预览友好版（proxy）生成
   * ------------------------------------------------------------
   * 背景：浏览器 <video> 不能像 Premiere 那样直接定位任意帧，
   *        只能「从最近的关键帧顺序解码」。
   *        ComfyUI 生成的视频关键帧极稀疏（15 秒只有 2 个，
   *        间隔 10.4 秒），拖到第 8 秒就要解 190 帧 → 拖动卡顿。
   *
   * 做法：导入后【后台】转码一份关键帧每 0.5 秒的版本，
   *        完成后把素材的预览地址换成它。
   *
   * 关键设计：
   *   · 全程异步，绝不阻塞用户 —— 转码期间用原片照常操作
   *   · 转码失败就静默放弃，用户不会察觉
   *   · 完成后只有「预览地址」变，时间轴上的片段不受影响
   *     （片段存的是 srcId，跟着素材走）
   * ============================================================ */
  const _proxyState = {};   // srcId -> 'pending' | 'done' | 'failed'

  async function startProxyOptimize(item) {
    if (!item || !item.id) return;
    if (_proxyState[item.id]) return;
    _proxyState[item.id] = 'pending';

    try {
      /* 1) 先确保后端能拿到这个视频（本地文件要先上传） */
      const inputRef = await ensureUploaded(item);

      /* 2) 请求转码 */
      const resp = await fetch(PROXY_BASE + '/video-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: inputRef }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));

      /* 3) 换预览地址 */
      const proxyUrl = PROXY_BASE + data.url;
      item.previewUrl = proxyUrl;      // 预览专用
      console.log('[预览优化] 已设置 previewUrl:', proxyUrl.slice(-40), '| item.id =', item.id);
      item.proxyReady = true;
      _proxyState[item.id] = 'done';

      /* ★ 记下源视频帧率（后端 probe 得到）。
         导出帧率选「跟随源」时要用它：
         导出帧率高于源帧率不会提升画质，只会产生重复帧、白白增大体积，
         所以「跟随源」是最省心的默认选择。 */
      if (data.src_fps && isFinite(Number(data.src_fps))) {
        item.srcFps = Number(data.src_fps);
        refreshSourceFps();
      }

      console.log('[预览优化] ' + item.name + ' 完成，用时 ' + data.elapsed + 's');

      /* 4) 如果当前正在预览这个素材，重建预览元素以用上新地址 */
      /* 正在预览这个素材：必须【先移除旧元素】再重建，
         否则旧的 blob 元素会一直留在 DOM 里，
         新元素即使创建了也可能被它挡住/混淆。 */
      if (state.currentSrcId === item.id) {
        try { state.currentVideo && state.currentVideo.pause(); } catch (e) { }
        state.currentVideo = null;
        state.currentSrcId = null;
        clearPreviewContent();          // ← 关键：清掉旧的媒体元素
        syncPreviewToPlayhead();
        console.log('[预览优化] 已切换预览到优化版');
      }
      renderBin();
    } catch (e) {
      _proxyState[item.id] = 'failed';
      console.warn('[预览优化] 跳过（不影响使用）:', e.message);
    }
  }

  function renderBin() {
    const box = $('veBin');
    box.innerHTML = '';
    if (state.bin.length === 0) {
      box.innerHTML = '<div style="color:var(--text-ghost);font-size:12.5px;padding:8px;">无素材</div>';
      return;
    }

    state.bin.forEach((b) => {
      const d = document.createElement('div');
      d.className = 've-bin-item' + (state.selectedBinId === b.id ? ' selected' : '');
      d.draggable = true;
      d.dataset.srcId = b.id;

      const thumb = document.createElement('div');
      thumb.className = 've-bin-thumb';
      const v = document.createElement('video');
      v.src = b.url;
      v.muted = true; v.playsInline = true; v.preload = 'metadata';
      thumb.appendChild(v);
      if (window.VideoMode) {
        window.VideoMode.captureFirstFrame(b.url, { maxWidth: 140 }).then((cover) => {
          if (cover) {
            const im = document.createElement('img');
            im.src = cover;
            thumb.innerHTML = '';
            thumb.appendChild(im);
            refreshZoomOverlay();
          }
        }).catch(() => { });
      }

      const meta = document.createElement('div');
      meta.className = 've-bin-meta';
      meta.innerHTML =
        '<div class="ve-bin-name" title="' + esc(b.name) + '">' + esc(b.name) + '</div>' +
        '<div class="ve-bin-info">' + b.duration.toFixed(1) + 's' +
        (b.width ? ' · ' + b.width + '×' + b.height : '') + '</div>';

      d.appendChild(thumb);
      d.appendChild(meta);

      // 拖拽：拖到时间轴
      d.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', b.id);
        e.dataTransfer.effectAllowed = 'copy';
      });
      // 双击：加到序列末尾
      d.addEventListener('dblclick', () => {
        addToSequence(b.id, null);
      });

      /* 点选：只标记为选中，不加入时间轴（双击才加入）
         ★ 素材与时间轴的选中互斥：
           点素材就把时间轴的片段选中清掉，反之亦然（见 initTimelineInteractions）。
           否则两个选中同时存在，Delete 到底删哪个就取决于监听注册顺序，
           用户会看到「先删时间轴、再按一次才删素材」的错乱行为。 */
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        state.selectedBinId = (state.selectedBinId === b.id) ? null : b.id;
        if (state.selectedBinId) {
          state.selectedUid = null;
          updateClipSelection();     // 只刷新高亮，不重建时间轴
        }
        renderBin();
      });

      /* 右键菜单：删除素材 */
      d.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        state.selectedBinId = b.id;
        state.selectedUid = null;    // 同上：焦点转到素材区
        updateClipSelection();
        renderBin();
        showBinContextMenu(e.clientX, e.clientY, b.id);
      });

      box.appendChild(d);
    });
  }

  /* ============================================================
   *  删除素材
   * ------------------------------------------------------------
   * 素材箱里的条目可以从时间轴移除（只是删引用），
   * 也可以从素材箱彻底删除。
   * 彻底删除时要一并清掉：
   *   · 时间轴上引用它的片段
   *   · 已上传 / 预加载的缓存（避免内存泄漏）
   * ============================================================ */
  function removeBinItem(srcId) {
    const idx = state.bin.findIndex(b => b.id === srcId);
    if (idx < 0) return;

    const item = state.bin[idx];
    const usedCount = state.seq.filter(c => c.srcId === srcId).length;

    const doRemove = () => {
      pushUndo('删除素材');

      /* 1) 从时间轴移除所有引用该素材的片段 */
      state.seq = state.seq.filter(c => c.srcId !== srcId);

      /* 2) 清理缓存 */
      delete state.uploadedToken[srcId];
      if (typeof _preloaded !== 'undefined' && _preloaded[srcId]) {
        try { _preloaded[srcId].pause(); _preloaded[srcId].removeAttribute('src'); _preloaded[srcId].load(); } catch (er) { }
        delete _preloaded[srcId];
      }
      /* 本地文件的 blob URL 由本页创建，需要主动释放 */
      if (item.blobUrl && item.url === item.blobUrl) {
        try { URL.revokeObjectURL(item.blobUrl); } catch (er) { }
      }

      /* 3) 从素材箱移除 */
      state.bin.splice(idx, 1);

      /* 4) 选中态清理 */
      if (state.selectedBinId === srcId) state.selectedBinId = null;

      /* 5) 如果当前预览的正是这个素材，清空预览 */
      if (state.currentSrcId === srcId) {
        state.currentSrcId = null;
        state.currentVideo = null;
        clearPreviewContent();
      }

      /* 6) 播放头/选中片段可能越界，重置到安全范围 */
      const total = seqDuration();
      if (state.playhead > total) state.playhead = total;
      if (state.selectedUid && !state.seq.some(c => c.uid === state.selectedUid)) {
        state.selectedUid = null;
      }

      renderBin();
      renderTimeline();
      renderProps();
      updatePlayhead();
      updateTransport();
      syncPreviewToPlayhead();
    };

    if (usedCount > 0) {
      if (!confirm('该素材正在时间轴上使用（' + usedCount + ' 个片段）。\n删除素材会同时移除这些片段，确定删除？')) return;
    }
    doRemove();
  }

  /* 素材箱右键菜单 */
  let _binMenuEl = null;
  function hideBinContextMenu() {
    if (_binMenuEl && _binMenuEl.parentNode) _binMenuEl.parentNode.removeChild(_binMenuEl);
    _binMenuEl = null;
  }

  function showBinContextMenu(x, y, srcId) {
    hideBinContextMenu();

    const menu = document.createElement('div');
    menu.className = 've-ctx-menu';
    menu.style.cssText = 'position:fixed;z-index:9999;min-width:132px;background:var(--bg-card);'
      + 'border:1px solid var(--border-soft);border-radius:6px;padding:4px;'
      + 'box-shadow:0 8px 24px rgba(0,0,0,.5);font-size:13px;';

    const mk = (label, danger, onClick) => {
      const it = document.createElement('div');
      it.textContent = label;
      it.style.cssText = 'padding:7px 10px;border-radius:4px;cursor:pointer;color:'
        + (danger ? '#ff6b6b' : 'var(--text-main)') + ';';
      it.addEventListener('mouseenter', () => { it.style.background = danger ? 'rgba(255,80,80,.15)' : 'rgba(255,255,255,.08)'; });
      it.addEventListener('mouseleave', () => { it.style.background = ''; });
      it.addEventListener('click', (ev) => { ev.stopPropagation(); hideBinContextMenu(); onClick(); });
      menu.appendChild(it);
    };

    mk('添加到时间轴', false, () => addToSequence(srcId, null));
    mk('删除素材', true, () => removeBinItem(srcId));

    document.body.appendChild(menu);
    /* 防止超出视口 */
    const r = menu.getBoundingClientRect();
    const nx = Math.min(x, window.innerWidth - r.width - 8);
    const ny = Math.min(y, window.innerHeight - r.height - 8);
    menu.style.left = Math.max(4, nx) + 'px';
    menu.style.top = Math.max(4, ny) + 'px';
    _binMenuEl = menu;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* ============================================================
   *  序列操作
   * ============================================================ */
  /** 新建一个片段对象 */
  function makeClip(srcId) {
    const src = srcById(srcId);
    const dur = (src && src.duration) || 2;
    return {
      uid: nextUid(),
      srcId: srcId,
      in: 0,
      out: dur,
      gap: 0,
      speed: 1.0,
      keep_pitch: true,
      brightness: 0,
      contrast: 1.0,
      saturation: 1.0,
      preset: 'none',
      fade_in: 0,
      fade_out: 0,
      fade_color: 'black',
      gain: 1.0,
      afade_in: 0,
      afade_out: 0,
      mute: false,
    };
  }

  /**
   * 加入序列。
   * @param {string} srcId
   * @param {number|null} atIndex 插入位置，null 表示末尾
   */
  function addToSequence(srcId, atIndex) {
    pushUndo();
    const c = makeClip(srcId);
    if (atIndex === null || atIndex === undefined || atIndex >= state.seq.length) {
      state.seq.push(c);
    } else {
      state.seq.splice(Math.max(0, atIndex), 0, c);
    }
    state.selectedUid = c.uid;
    /* ★ 加入时间轴后，操作焦点转到时间轴：
       清掉素材区选中，否则按 Delete 会删素材而不是刚加的片段 */
    state.selectedBinId = null;
    renderAll();
    renderBin();
    toast('已加入序列', 'ok');
  }

  function removeClip(uid) {
    pushUndo();
    const i = state.seq.findIndex(c => c.uid === uid);
    if (i < 0) return;
    state.seq.splice(i, 1);
    if (state.selectedUid === uid) state.selectedUid = null;
    renderAll();
  }

  /* ============================================================
   *  在播放头处分割
   * ------------------------------------------------------------
   * 规则（这次改动的重点）：
   *   · 播放头落在【某个片段内部】就分割那一段，不管它有没有被选中。
   *     以前必须先选中片段才能分，用户得「点一下片段 → 再点分割」，
   *     多一步操作，而且容易分错段（选中的和播放头所在的不一致）。
   *   · 播放头落在【片段之间的空隙】时：
   *       有选中片段 → 仍然分割选中的那段（保留旧习惯）
   *       没有选中   → 提示无法分割
   *   · 播放头在片段最前/最后 0.05 秒内视为不在内部，避免切出 0 长度片段。
   * ============================================================ */
  function splitAtPlayhead() {
    if (state.seq.length === 0) {
      toast('序列为空，先把素材拖到时间轴', 'error');
      return;
    }

    const starts = clipStarts();

    /* ① 优先：播放头所在的片段（未选中也能分割） */
    const hit = clipAtTime(state.playhead);
    let target = null;
    if (hit) {
      const local = hit.local;
      const dur = clipDuration(hit.clip);
      /* 太靠两端就切出 0 长度片段，没意义 */
      if (local > 0.05 && local < dur - 0.05) {
        target = { clip: hit.clip, index: hit.index, start: hit.start, local, dur };
      }
    }

    /* ② 播放头在空隙里：退回到「选中片段」的行为 */
    if (!target) {
      const sel = selectedClip();
      if (sel) {
        const idx = state.seq.findIndex(x => x.uid === sel.uid);
        if (idx >= 0) {
          const start = starts[idx];
          const dur = clipDuration(sel);
          const local = state.playhead - start;
          if (local > 0.05 && local < dur - 0.05) {
            target = { clip: sel, index: idx, start, local, dur };
          }
        }
      }
    }

    if (!target) {
      /* 给出能指导下一步的提示 */
      const sel = selectedClip();
      if (!sel) {
        toast('播放头不在片段内部：请把播放头移到要分割的位置', 'error');
      } else {
        toast('播放头不在片段内部（太靠近首尾）', 'error');
      }
      return;
    }

    const c = target.clip;
    const idx = target.index;
    const local = target.local;

    pushUndo();
    // 分割点对应的源时间
    const splitSrc = c.in + local * (c.speed || 1);

    const right = JSON.parse(JSON.stringify(c));
    right.uid = nextUid();
    right.in = splitSrc;
    right.gap = 0;

    c.out = splitSrc;

    state.seq.splice(idx + 1, 0, right);
    state.selectedUid = right.uid;
    renderAll();
    toast('已分割', 'ok');
  }

  /* ============================================================
   *  时间轴渲染
   * ============================================================ */
  /* ============================================================
   *  撤销 / 重做
   * ------------------------------------------------------------
   * 做法：每次「可能改变序列」的操作前，把整个 seq 深拷贝进栈。
   * seq 最多几十个片段、每段十几个数字字段，拷贝开销可以忽略，
   * 比做增量 diff 简单可靠得多。
   *
   * 注意：拖拽/裁剪这类连续操作，只在「开始时」记录一次快照，
   * 否则拖动过程中会塞进几十个无意义的中间态。
   * ============================================================ */
  const UNDO_LIMIT = 60;

  /** 记录一次快照（在修改之前调用） */
  function pushUndo() {
    state._seqDirty = true;
    state.undoStack.push({
      seq: JSON.parse(JSON.stringify(state.seq)),
      selectedUid: state.selectedUid,
    });
    if (state.undoStack.length > UNDO_LIMIT) state.undoStack.shift();
    state.redoStack.length = 0;
    updateUndoButtons();
  }

  function undo() {
    if (state.undoStack.length === 0) {
      toast("没有可撤销的操作");
      return;
    }
    // 当前状态压入 redo
    state.redoStack.push({
      seq: JSON.parse(JSON.stringify(state.seq)),
      selectedUid: state.selectedUid,
    });
    const prev = state.undoStack.pop();
    state.seq = prev.seq;
    state.selectedUid = prev.selectedUid;
    // 选中项可能已不存在
    if (!state.seq.find(c => c.uid === state.selectedUid)) state.selectedUid = null;
    stopPlay();
    renderAll();
    updateUndoButtons();
    toast("已撤销");
  }

  function redo() {
    if (state.redoStack.length === 0) {
      toast("没有可重做的操作");
      return;
    }
    state.undoStack.push({
      seq: JSON.parse(JSON.stringify(state.seq)),
      selectedUid: state.selectedUid,
    });
    const next = state.redoStack.pop();
    state.seq = next.seq;
    state.selectedUid = next.selectedUid;
    if (!state.seq.find(c => c.uid === state.selectedUid)) state.selectedUid = null;
    stopPlay();
    renderAll();
    updateUndoButtons();
    toast("已重做");
  }

  function updateUndoButtons() {
    const u = document.getElementById("veUndoBtn");
    const r = document.getElementById("veRedoBtn");
    if (u) {
      u.disabled = state.undoStack.length === 0;
      u.title = "撤销 (Ctrl+Z)  可撤销 " + state.undoStack.length + " 步";
    }
    if (r) {
      r.disabled = state.redoStack.length === 0;
      r.title = "重做 (Ctrl+Y)";
    }
  }

  /* ============================================================
   *  预览音量
   * ============================================================ */
  /* 静音按钮图标：用 SVG 而不是 emoji
     —— 之前点一下就变回 🔇 那种彩色 emoji，和其它线条图标不一致。 */
  const SVG_VOLUME_ON = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
  const SVG_VOLUME_OFF = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>';

  function updateMuteBtn() {
    const b = document.getElementById("veMuteBtn");
    if (!b) return;
    b.innerHTML = state.previewMuted ? SVG_VOLUME_OFF : SVG_VOLUME_ON;
    b.title = state.previewMuted ? "取消静音" : "预览静音";
  }

  function applyPreviewVolume() {
    const v = state.currentVideo;
    if (!v) return;
    v.muted = state.previewMuted;
    v.volume = Math.max(0, Math.min(1, state.previewVolume));
  }

  function renderAll() {
    /* 序列改了，之前应用的结果就过期了 → 预览回到时间轴 */
    if (state.appliedUrl && state.previewMode === 'applied' && state._seqDirty) {
      state.appliedUrl = null;
      state.previewMode = 'timeline';
      state._seqDirty = false;
    }
    renderTimeline();
    renderProps();
    updateTransport();
    /* 「N 个片段 · x.x s」已按需求移除（原 veSeqInfo 元素不存在了） */
    /* 序列变化会影响「导出/保存」是否可用 */
    if (typeof setBusy === 'function') setBusy(state.busy);
  }

  /* ============================================================
   *  刻度尺渲染（秒刻度 / 帧刻度自适应）
   * ------------------------------------------------------------
   * 缩放不够大时：只画秒级刻度（和以前一样）。
   * 放到足够大时：每一帧都画一根细竖线 —— 这时用户是在按帧
   *   精修，需要看到「帧」这一级的边界。
   *
   * 切换阈值看【帧间距】而不是固定 px/s：
   *   帧率不同，同一个 px/s 下一帧的宽度差很多（24fps 与 60fps 差 2.5 倍）。
   *   帧间距 >= 5px 才显示帧刻度，否则线会糊成一片。
   *
   * 粗亮帧线（主刻度）的规则：
   *   在显示的每一帧里，按「能让标注不重叠」的步长挑出主刻度，
   *   例如每秒画 / 每 5 帧画，给它更粗更亮的线 + 帧号文字。
   *   这样既能看到帧边界，又有一个能读数的参考点。
   * ============================================================ */
  function renderRulerTicks(ruler, total, width) {
    const fps = getExportFps();
    const pxPerSec = state.pxPerSec || 80;
    const framePx = pxPerSec / fps;          // 一帧占多少像素
    const showFrames = framePx >= 5;         // 够宽才画帧刻度

    /* ---- 秒刻度（始终存在，作为上层参照） ---- */
    const targets = [1, 2, 5, 10, 15, 30, 60];
    let step = 1;
    for (const t of targets) {
      if (t * pxPerSec >= 56) { step = t; break; }
      step = t;
    }
    for (let t = 0; t <= total + step; t += step) {
      const x = t * pxPerSec;
      if (x > width) break;
      const tick = document.createElement('div');
      tick.className = 've-ruler-tick';
      tick.style.left = x + 'px';
      tick.textContent = (step < 1 ? t.toFixed(2) : t) + 's';
      ruler.appendChild(tick);
    }

    if (!showFrames || !isFinite(framePx) || framePx <= 0) return;

    /* ---- 帧刻度 ---- */
    const totalFrames = Math.max(1, Math.round(total * fps));

    /* 主刻度步长：标注文字约需 34px 宽，据此挑一个「每 N 帧」
       既能保持节奏、又不至于文字挤在一起 */
    const labelNeed = 34;
    const stepCandidates = [1, 2, 5, 10, fps, fps * 2, fps * 5, fps * 10];
    let majorStep = 1;
    for (const s of stepCandidates) {
      if (s * framePx >= labelNeed) { majorStep = s; break; }
      majorStep = s;
    }
    majorStep = Math.max(1, Math.round(majorStep));

    /* 用文档片段一次性插入，避免上千次 DOM 操作导致卡顿 */
    const frag = document.createDocumentFragment();

    for (let f = 0; f <= totalFrames; f++) {
      const x = (f / fps) * pxPerSec;
      if (x > width) break;

      const isMajor = (f % majorStep === 0);
      const line = document.createElement('div');
      line.className = 've-frame-tick' + (isMajor ? ' major' : '');
      line.style.left = x + 'px';

      if (isMajor) {
        /* 主刻度标注：直接给数字，不加「第/帧」。
           整秒处写成「1s」，让秒数和帧号能一眼区分开
           （否则 24 和 24s 会混在一起看不出哪个是秒）。
           ★ 用 data-label 而不是 textContent：
             文字由 CSS 的 ::after + attr() 渲染，
             这样文字不会参与元素宽度计算，竖线始终是精确的 2px。 */
        const isWholeSec = (f % fps === 0);
        line.dataset.label = isWholeSec
          ? (f / fps) + 's'
          : String(f + 1);
      }
      frag.appendChild(line);
    }
    ruler.appendChild(frag);
  }

  /** 更新「缩放 xx px/s」文字 */
  function updateZoomLabel() {
    const el = $('veZoomLabel');
    if (el) el.textContent = '缩放 ' + Math.round(state.pxPerSec) + 'px/s';
  }

  /* ============================================================
   *  缩放时间轴：保持播放头在屏幕上的位置稳定
   * ------------------------------------------------------------
   * 症状：拖动「缩放」滑块时，放大正常（播放头稳在中间），
   *       但一缩小播放头就乱跳。
   *
   * 原因：旧实现只改了 state.pxPerSec 然后 renderTimeline()，
   *       再调 followPlayhead()。而 followPlayhead 的职责是
   *       「播放头跑出视窗才拉回来」—— 只要播放头还在可视区内，
   *       它什么都不做，scrollLeft 保持原来的像素值。
   *       但缩放后「每像素代表的时间」变了：
   *         · 放大时内容变宽，旧 scrollLeft 对应的时刻变早，
   *           但内容够宽，滚动被夹在合法范围内，看起来还行；
   *         · 缩小时内容变窄，旧 scrollLeft 可能超出新的最大滚动量，
   *           浏览器强制夹紧，播放头位置就被「扯」走了 ——
   *           表现就是乱跳。
   *
   * 正确做法：缩放前后保持「播放头在视窗里的相对位置」不变。
   *   记下缩放前播放头相对视窗中心的偏移比例，
   *   缩放后按同样的比例换算回新的 scrollLeft。
   *   这样放大缩小都围绕播放头进行，视觉上完全稳定。
   * ============================================================ */
  function applyZoomKeepingPlayhead(newPps, oldPps) {
    const scroll = $('veTlScroll');
    const vw = scroll ? scroll.clientWidth : 0;

    /* 缩放前：播放头在视窗中的屏幕位置（像素） */
    let anchorOnScreen = null;
    if (scroll && vw > 0) {
      anchorOnScreen = state.playhead * oldPps - scroll.scrollLeft;
      /* 优先用「播放头相对视窗中心」做锚点；
         若播放头不在视窗内，就退化成居中显示，避免出现莫名的偏移 */
      if (anchorOnScreen < 0 || anchorOnScreen > vw) {
        anchorOnScreen = vw / 2;
      }
    }

    state.pxPerSec = newPps;
    updateZoomLabel();
    renderTimeline();

    if (!scroll || vw <= 0) return;

    /* 缩放后：按同样的屏幕位置反推 scrollLeft
       scrollLeft = 播放头的像素坐标 - 它在屏幕上的位置

       ★ 先强制一次布局读取（void scroll.offsetWidth）
       ------------------------------------------------------------
       renderTimeline() 里刚改了内容宽度，浏览器可能还没重排；
       此时直接读 scroll.scrollWidth 会拿到【旧的】宽度，
       算出来的 maxScroll 是错的，scrollLeft 被夹到错误位置，
       表现就是缩小后播放头乱跳。读一次 offsetWidth 强制同步重排。 */
    void scroll.offsetWidth;

    const phX = state.playhead * newPps;
    const maxScroll = Math.max(0, scroll.scrollWidth - vw);
    const target = Math.max(0, Math.min(maxScroll, phX - anchorOnScreen));

    /* 变化小于 1px 就不写，避免亚像素抖动 */
    if (Math.abs(target - scroll.scrollLeft) >= 1) {
      scroll.scrollLeft = target;
    }
    requestScrollbarUpdate();
  }

  /** 缩放到刚好显示整个序列（无滚动） */
  function fitToWindow() {
    const scroll = $('veTlScroll');
    if (!scroll) return;

    const total = seqDuration();
    if (total <= 0) return;

    /* 留一点余量：右边留 40px，避免最后一块贴边
       ★ 用 offsetWidth 而非 clientWidth：后者会随内部内容宽度变化，
         在「放得下 / 放不下」临界点附近来回算，导致滚动条与时间轴抖动。 */
    const availW = scroll.offsetWidth - 48;
    if (availW <= 0) return;

    let px = availW / total;

    /* 夹到滑块范围内（2~800）*/
    const slider = $('veZoom');
    const lo = parseFloat(slider.min);
    const hi = parseFloat(slider.max);
    px = Math.max(lo, Math.min(hi, px));

    /* 用带锚点的缩放，与滑块拖动保持一致的播放头行为：
       否则「适应窗口」这种大幅缩小同样会把播放头甩飞。 */
    const oldPps = state.pxPerSec;
    slider.value = px;
    applyZoomKeepingPlayhead(px, oldPps);

    /* 缩到最小仍放不下时，说明总时长太长，提示一下 */
    if (total * lo > availW) {
      toast('序列较长，已缩到最小，可横向滚动查看');
    }
  }


  /* ============================================================
   *  自定义时间轴滚动条
   * ------------------------------------------------------------
   * 原生滚动条没法加箭头，也难命中，所以自己实现一条：
   *   · 两端三角箭头：按住可连续滚动
   *   · 轨道：点击跳转到该位置
   *   · 滑块：拖动定位
   * 状态每次都从 veTlScroll 的真实 scrollLeft / scrollWidth 同步，
   * 不需要额外维护一份状态。
   * ============================================================ */
  let _sbDrag = null;   // 滑块拖动状态
  let _sbHoldTimer = null;
  let _sbHoldInterval = null;

  let _sbRafPending = false;

  /** 合并同一帧内的多次滚动条刷新请求（缩放拖动时会连续触发） */
  function requestScrollbarUpdate() {
    if (_sbRafPending) return;
    _sbRafPending = true;
    requestAnimationFrame(() => {
      _sbRafPending = false;
      updateScrollbar();
    });
  }

  /** 把真实滚动位置同步到自定义滚动条 */
  function updateScrollbar() {
    const sc = $('veTlScroll');
    const sb = $('veScrollbar');
    const track = $('veScrollTrack');
    const thumb = $('veScrollThumb');
    const btnL = $('veScrollLeft');
    const btnR = $('veScrollRight');
    if (!sc || !sb || !track || !thumb) return;

    const contentW = sc.scrollWidth;
    const viewW = sc.clientWidth;
    const maxScroll = Math.max(0, contentW - viewW);

    /* ★ 滚动条【永不隐藏】，且【不做任何状态切换】
       ------------------------------------------------------------
       之前尝试过「放得下时铺满 + 变暗」的 no-scroll 状态，
       结果在临界点（内容宽度 ≈ 可视宽度）附近剧烈闪动：
         maxScroll = 0 → 铺满 800px、淡色
         maxScroll = 2 → 比例 798px、亮色
       宽度和颜色同时翻转，看起来就是忽长忽短、忽明忽暗。
       根源是【同一处状态被两套规则切换】，只要有分支就会在
       临界点反复横跳。

       现在只用一条连续公式：滑块宽度 = 轨道宽 × (可视宽 / 内容宽)，
       放得下时自然等于轨道宽（精确铺满），放不下时按比例缩短。
       没有任何 if 分支，就不会有跳变的可能。 */
    sb.style.display = 'flex';

    const trackW = track.clientWidth;
    if (trackW <= 0) return;

    /* 统一公式（clamp 到 [40, trackW]）：
       内容 <= 可视 → ratio >= 1 → 取 trackW，正好铺满
       内容 >  可视 → ratio <  1 → 按比例 */
    const ratioRaw = contentW > 0 ? (viewW / contentW) : 1;
    const thumbW = Math.min(trackW, Math.max(40, Math.round(trackW * Math.min(1, ratioRaw))));
    const travel = Math.max(0, trackW - thumbW);
    const left = maxScroll > 0 ? (sc.scrollLeft / maxScroll) * travel : 0;

    thumb.style.width = thumbW + 'px';
    thumb.style.left = left + 'px';

    /* 箭头到达边界时置灰。
       无需滚动时 maxScroll = 0，两个条件都成立，天然是灰的。 */
    if (btnL) btnL.classList.toggle('disabled', sc.scrollLeft <= 0);
    if (btnR) btnR.classList.toggle('disabled', maxScroll <= 1 || sc.scrollLeft >= maxScroll - 1);
  }

  function scrollByStep(dir) {
    const sc = $('veTlScroll');
    if (!sc) return;
    /* 一次滚约 80% 可视宽度，接近常见滚动条行为 */
    sc.scrollLeft += dir * Math.max(60, sc.clientWidth * 0.8);
    updateScrollbar();
  }

  function initCustomScrollbar() {
    const sc = $('veTlScroll');
    const track = $('veScrollTrack');
    const thumb = $('veScrollThumb');
    const btnL = $('veScrollLeft');
    const btnR = $('veScrollRight');
    if (!sc || !track || !thumb) return;

    /* ---- 箭头：单击一步，按住连续 ---- */
    function bindArrow(btn, dir) {
      if (!btn) return;
      const stop = () => {
        clearTimeout(_sbHoldTimer);
        clearInterval(_sbHoldInterval);
        _sbHoldTimer = null;
        _sbHoldInterval = null;
      };
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        if (btn.classList.contains('disabled')) return;
        scrollByStep(dir);
        _sbHoldTimer = setTimeout(() => {
          _sbHoldInterval = setInterval(() => scrollByStep(dir), 60);
        }, 320);
      });
      btn.addEventListener('mouseup', stop);
      btn.addEventListener('mouseleave', stop);
    }
    bindArrow(btnL, -1);
    bindArrow(btnR, 1);
    window.addEventListener('mouseup', () => {
      clearTimeout(_sbHoldTimer);
      clearInterval(_sbHoldInterval);
      _sbHoldTimer = null;
      _sbHoldInterval = null;
    });

    /* ---- 滑块拖动 ---- */
    thumb.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const trackW = track.clientWidth;
      const thumbW = thumb.offsetWidth;
      const travel = Math.max(1, trackW - thumbW);
      const maxScroll = Math.max(1, sc.scrollWidth - sc.clientWidth);
      const startX = e.clientX;
      const startScroll = sc.scrollLeft;

      document.body.style.userSelect = 'none';

      const move = (ev) => {
        const dx = ev.clientX - startX;
        sc.scrollLeft = startScroll + (dx / travel) * maxScroll;
        updateScrollbar();
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        document.body.style.userSelect = '';
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

    /* ---- 轨道点击：点哪滚哪（滑块向该位置移动） ---- */
    track.addEventListener('mousedown', (e) => {
      if (e.target === thumb) return;   // 点在滑块上走拖动逻辑
      e.preventDefault();
      const rect = track.getBoundingClientRect();
      const thumbW = thumb.offsetWidth;
      /* 让滑块中心对准点击位置 */
      const clickX = e.clientX - rect.left - thumbW / 2;
      const travel = Math.max(1, track.clientWidth - thumbW);
      const maxScroll = Math.max(0, sc.scrollWidth - sc.clientWidth);
      sc.scrollLeft = (Math.max(0, Math.min(travel, clickX)) / travel) * maxScroll;
      updateScrollbar();
    });

    /* ---- 滚动区自身滚动时同步 ---- */
    sc.addEventListener('scroll', updateScrollbar, { passive: true });

    /* ---- 窗口尺寸变化 ---- */
    window.addEventListener('resize', () => requestAnimationFrame(updateScrollbar));
  }

  /* ============================================================
   *  音量曲线（片段内的一条白线）
   * ------------------------------------------------------------
   * 纵轴：片段高度。增益 gain ∈ [0, 2] 映射到
   *       gain=0 → 底部, gain=1 → 中间, gain=2 → 顶部。
   *       （gain 超过 1 会画出中线以上，一眼就能看出被放大）
   *
   * 横轴：片段时长。若有声音淡入/淡出，两端线性下垂到 0。
   *
   * 用 SVG 画折线，只有几个点，开销可以忽略。
   * ============================================================ */

  function buildVolumeCurve(c, dur) {
    if (!dur || dur <= 0) return null;

    const gain = (c.gain === undefined || c.gain === null) ? 1.0 : Number(c.gain);
    const afi = Math.max(0, Math.min(dur, Number(c.afade_in) || 0));
    const afo = Math.max(0, Math.min(dur, Number(c.afade_out) || 0));
    const muted = !!c.mute;

    const W = 1000;   // 内部坐标系宽度
    const H = 100;    // 内部坐标系高度

    /* 增益 → y 坐标（0 在底部，2 在顶部） */
    const gainToY = (g) => {
      const v = Math.max(0, Math.min(2, g));
      return H - (v / 2) * H;
    };

    /* 时间 → x 坐标 */
    const tToX = (t) => (t / dur) * W;

    /* 构建采样点
       ------------------------------------------------------------
       端点不是无条件取 0，而是按有没有淡变决定：
         · 有淡入 → 起点增益 0，淡入结束时到 gain
         · 没淡入 → 起点就是 gain（水平线）
       否则「无淡变」会被画成底部一条线，而不是中间那条水平线。 */
    const pts = [];
    if (afi > 0) {
      pts.push([0, 0]);            // 从静音开始
      pts.push([afi, gain]);        // 淡入结束到目标增益
    } else {
      pts.push([0, gain]);          // 起点直接就是目标增益
    }
    
    if (afo > 0) {
      pts.push([dur - afo, gain]);  // 淡出开始
      pts.push([dur, 0]);           // 到片段末尾归零
    } else {
      pts.push([dur, gain]);        // 终点仍是目标增益
    }
    
    /* 按时间排序 */
    pts.sort((a, b) => a[0] - b[0]);

    const clean = [];
    for (const pt of pts) {
      if (clean.length && Math.abs(clean[clean.length - 1][0] - pt[0]) < 1e-6) {
        clean[clean.length - 1] = pt;
      } else {
        clean.push(pt);
      }
    }

    const coords = clean.map(pt => tToX(pt[0]).toFixed(1) + ',' + gainToY(pt[1]).toFixed(1)).join(' ');

    /* 中线（gain = 1）的参考虚线 */
    const midY = gainToY(1).toFixed(1);

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H + '');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 've-clip-volcurve');
    svg.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;' +
      'pointer-events:none;overflow:visible;';

    /* 中线参考（很淡） */
    const midLine = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    midLine.setAttribute('x1', '0');
    midLine.setAttribute('x2', String(W));
    midLine.setAttribute('y1', midY);
    midLine.setAttribute('y2', midY);
    midLine.setAttribute('stroke', 'rgba(255,255,255,0.26)');
    midLine.setAttribute('stroke-width', '1');
    midLine.setAttribute('vector-effect', 'non-scaling-stroke');
    midLine.setAttribute('stroke-dasharray', '4 4');
    svg.appendChild(midLine);

    /* 主曲线 */
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', coords);
    poly.setAttribute('fill', 'none');
    /* 音量线颜色固定（偏白），静音时变红 */
    poly.setAttribute('stroke', muted ? 'rgba(255,120,120,0.95)' : 'rgba(255,255,255,0.92)');
    poly.setAttribute('stroke-width', '3');
    poly.setAttribute('stroke-linecap', 'round');
    poly.setAttribute('stroke-linejoin', 'round');
    poly.setAttribute('vector-effect', 'non-scaling-stroke');
    if (muted) poly.setAttribute('stroke-dasharray', '5 4');
    svg.appendChild(poly);

    return svg;
  }

  function renderTimeline() {
    const inner = $('veTlInner');
    const ruler = $('veRuler');
    const track = $('veTrack');

    const total = Math.max(seqDuration(), 1);

    /* ★ 宽度计算必须用【不会自我影响】的度量
       ------------------------------------------------------------
       原来这里用 scroll.clientWidth：
         scrollWidth(内容) ← 依赖 → clientWidth(可视)
       而 clientWidth 又会因为内容是否溢出、滚动条状态而变，
       于是缩放时两者互相拉扯，出现「忽长忽短、忽明忽暗」的抖动
       （在 120px/s 以下、内容刚好在「放得下 / 放不下」临界附近最明显）。

       现在改用 tlScroll 的 offsetWidth：
         它是元素的【边框盒宽度】，只由布局给定，
         完全不随内部内容宽度变化，因此不存在反馈回路。
       滚动条常驻后也没有「原滚动条占位变化」的问题。 */
    const tlScroll = $('veTlScroll');
    const viewW = (tlScroll && tlScroll.offsetWidth) || 400;
    const width = Math.max(viewW, total * state.pxPerSec + 40);
    inner.style.width = width + 'px';

    // ---- 刻度尺 ----
    ruler.innerHTML = '';
    renderRulerTicks(ruler, total, width);

    // ---- 轨道片段 ----
    track.innerHTML = '';
    const starts = clipStarts();

    state.seq.forEach((c, i) => {
      const src = srcById(c.srcId);
      const start = starts[i];
      const dur = clipDuration(c);

      const el = document.createElement('div');
      el.className = 've-clip' + (c.uid === state.selectedUid ? ' selected' : '');
      el.dataset.uid = c.uid;
      el.style.left = (start * state.pxPerSec) + 'px';
      el.style.width = Math.max(8, dur * state.pxPerSec) + 'px';

      /* 片段底色固定（由 CSS 变量控制），不再随画面参数变化 ——
         色彩调节的效果直接看预览窗即可。 */

      // 淡入淡出三角
      if (c.fade_in > 0) {
        const f = document.createElement('div');
        f.className = 've-clip-fade';
        f.style.left = '0';
        f.style.width = Math.min(dur, c.fade_in) * state.pxPerSec + 'px';
        el.appendChild(f);
      }
      if (c.fade_out > 0) {
        const f = document.createElement('div');
        f.className = 've-clip-fade out';
        f.style.right = '0';
        f.style.width = Math.min(dur, c.fade_out) * state.pxPerSec + 'px';
        el.appendChild(f);
      }

      const label = document.createElement('div');
      label.className = 've-clip-label';
      label.textContent = (src ? src.name : '片段') + ' #' + (i + 1);
      el.appendChild(label);

      const durEl = document.createElement('div');
      durEl.className = 've-clip-dur';
      durEl.textContent = dur.toFixed(2) + 's';
      el.appendChild(durEl);

      /* 音量曲线：一条横线表示增益，淡入淡出时两端会下垂
         线的高度直接反映 gain（0~2 倍映射到片段底部~顶部）。
         静音时画一条虚线表示 0。 */
      const volLine = buildVolumeCurve(c, dur);
      if (volLine) el.appendChild(volLine);

      // 裁剪手柄
      const hl = document.createElement('div');
      hl.className = 've-clip-handle left';
      hl.dataset.uid = c.uid;
      hl.dataset.side = 'left';
      el.appendChild(hl);

      const hr = document.createElement('div');
      hr.className = 've-clip-handle right';
      hr.dataset.uid = c.uid;
      hr.dataset.side = 'right';
      el.appendChild(hr);

      track.appendChild(el);
    });

    updatePlayhead();
    /* 内容宽度变了，滚动条要跟着更新。
       ★ 用 requestScrollbarUpdate 合并同一帧内的多次请求：
         拖动缩放滑块时 renderTimeline 会连续触发，
         每次都排一个 rAF 会让滚动条在同一帧里被反复重算/重绘，
         表现为滑块「忽长忽短」的闪动。 */
    requestScrollbarUpdate();
  }

  /** 只更新片段选中高亮，不重建 DOM（拖动时需要） */
  function updateClipSelection() {
    const track = $('veTrack');
    if (!track) return;
    track.querySelectorAll('.ve-clip').forEach((el) => {
      el.classList.toggle('selected', el.dataset.uid === state.selectedUid);
    });
    applyLiveFilter();   // 选中变了，同步预览滤镜
  }

  /* ============================================================
   *  播放跟随：让播放头自动滚动到合适位置
   * ------------------------------------------------------------
   * 规则（按需求）：
   *   · 播放头越过视窗中线才开始跟随
   *   · 跟随期间播放头保持在视窗中线
   *   · 序列末端进入视窗后停止跟随，播放头继续走到结尾
   * 这样长序列播放时不会「跑出屏幕」，短序列又不会无谓地滚。
   * ============================================================ */
  /* ============================================================
   *  播放跟随
   * ------------------------------------------------------------
   * 规则：
   *   1. 播放头越过视窗中线 → 开始跟随，让它停在中线
   *   2. 序列末端已进入视窗 → 停止跟随，播放头自己走到结尾
   *   3. 兜底：如果播放头已经跑出视窗（手动平移过、或缩放变化），
   *      无论如何都要把它拉回可见范围，否则会「消失」
   *
   * 踩过的坑：这个函数原先只写在 seekTo() 里，
   * 而播放走的是 tick()（requestAnimationFrame），
   * 那里没有调用它 —— 于是播放时完全不跟随。
   * ============================================================ */
  function followPlayhead() {
    const scroll = $('veTlScroll');
    if (!scroll) return;

    const vw = scroll.clientWidth;
    if (vw <= 0) return;

    const phX = state.playhead * state.pxPerSec;
    const sl = scroll.scrollLeft;
    const midX = vw / 2;
    const maxScroll = Math.max(0, scroll.scrollWidth - vw);

    /* 播放头相对视窗的横坐标 */
    const phOnScreen = phX - sl;

    /* ---- 兜底：播放头跑出视窗，强制拉回 ---- */
    const margin = 16;
    if (phOnScreen < margin || phOnScreen > vw - margin) {
      const target = Math.max(0, Math.min(maxScroll, phX - midX));
      /* 变化小于 1px 就不写，避免亚像素抖动 */
      if (Math.abs(target - sl) >= 1) scroll.scrollLeft = target;
      return;
    }

    /* ---- ★ 手动拖动播放头时不做「跟随」----
       ------------------------------------------------------------
       手已经在拖了，如果视窗还自己滚，播放头会在屏幕上打滑，
       拖到哪都对不准，手感很差。
       拖动时只在播放头【即将跑出视窗】时才补一下滚动，
       保证能继续往外拖，但绝不让视窗主动追着播放头跑。 */
    if (state.scrubbingApplied) {
      const edge = 40;
      if (phOnScreen > vw - edge) {
        /* 贴到右边缘：小步右移，留出继续拖动的空间 */
        const target = Math.min(maxScroll, phX - vw + edge);
        if (target - sl >= 1) scroll.scrollLeft = target;
      } else if (phOnScreen < edge && sl > 0) {
        const target = Math.max(0, phX - edge);
        if (sl - target >= 1) scroll.scrollLeft = target;
      }
      return;
    }

    /* ---- 规则 1：还没越过中线，不动 ---- */
    if (phOnScreen < midX) return;

    /* ---- 规则 2：序列末端已经能看到，停止跟随 ---- */
    const endX = seqDuration() * state.pxPerSec;
    if ((endX - sl) <= vw - 8) return;

    /* ---- 跟随：让播放头停在视窗中线 ---- */
    const target = Math.max(0, Math.min(maxScroll, phX - midX));
    /* 变化小于 1px 就不写，避免亚像素抖动 */
    if (Math.abs(target - sl) >= 1) scroll.scrollLeft = target;
  }

  function updatePlayhead() {
    const ph = $('vePlayhead');
    ph.style.left = (state.playhead * state.pxPerSec) + 'px';
  }

  /* ============================================================
   *  帧显示
   * ------------------------------------------------------------
   * 帧率不再是固定 24，而是【跟随导出设置】：
   *   · 导出时用弹窗里选的 fps（ops.fps 传给后端出片）；
   *   · 时间轴上的「第 xxx 帧」用同一个值换算，保证与成片一致。
   * 这样无论源视频是 24 / 25 / 30 / 60fps，成片帧率和显示的帧号
   * 都由用户选定的导出帧率决定，不会出现「显示 24 帧但导出 30 帧」的错位。
   *
   * 精度策略：
   *   · 播放中 / 拖动中：每帧重算，按当前 playhead 直接换算，跟随流畅；
   *   · 停止后：以播放头最终落点为准，精确到帧；
   *   · 帧号收敛到 1..总帧数，不出现「第 0 帧」或超出总帧数。
   * 帧号从 1 开始（「第几帧」比「第 0 帧」自然）。
   * ============================================================ */
  const FPS_PRESETS = [12, 15, 24, 25, 30, 50, 60];

  /** 当前生效的帧率（导出设置改动时由 syncExportFps 更新） */
  let _currentFps = 24;

  /** 导出帧率是否处于「跟随源」模式 */
  let _fpsFollowSource = true;

  /* ============================================================
   *  「跟随源」的实现
   * ------------------------------------------------------------
   * 导出帧率高于源帧率不会提升画质 —— 只是把同一张画面
   * 重复填进更多帧位，体积变大、流畅度不变（真正的插帧是另一回事）。
   * 所以默认「跟随源」，用源视频自身的帧率导出。
   *
   * 源帧率从后端 probe 得到（/video-proxy 响应里的 src_fps），
   * 存在每个素材的 item.srcFps 上。
   *
   * 序列里可能混有不同帧率的素材：
   *   · 取【序列里用到的素材的最大帧率】，避免把高帧率素材降帧；
   *   · 四舍五入到最近的整数帧，并夹到 1~120；
   *   · 万一还没有任何素材帧率（转码未完成），先生效 24，等
   *     refreshSourceFps() 拿到数据后自动纠正。
   * ============================================================ */

  /** 取序列中用到素材的最大源帧率；没有数据时返回 0 */
  function sequenceSourceFps() {
    let best = 0;
    for (const c of state.seq) {
      const src = srcById(c.srcId);
      const f = src && Number(src.srcFps);
      if (isFinite(f) && f > best) best = f;
    }
    /* 序列为空时，退回素材箱里的最大帧率（便于打开编辑器就有合理默认值） */
    if (best <= 0) {
      for (const s of state.bin) {
        const f = Number(s && s.srcFps);
        if (isFinite(f) && f > best) best = f;
      }
    }
    return best;
  }

  /** 源帧率规范化成可用的整数值 */
  function normalizedSourceFps() {
    const raw = sequenceSourceFps();
    if (!isFinite(raw) || raw <= 0) return 0;
    return Math.max(1, Math.min(120, Math.round(raw)));
  }

  /** 源帧率数据有更新时调用：若处于跟随源模式，重新套用 */
  function refreshSourceFps() {
    if (!_fpsFollowSource) return;
    applyFollowSourceFps();
  }

  function applyFollowSourceFps() {
    const f = normalizedSourceFps();
    if (f > 0) setExportFps(f);
    else setExportFps(24);      // 还不知道源帧率，先给个稳妥值
    syncFpsControlUI();
  }

  function getExportFps() {
    const v = Number(_currentFps);
    return (isFinite(v) && v >= 1 && v <= 120) ? v : 24;
  }

  /** 设置帧率并立即刷新帧显示（导出弹窗改 fps 时调用） */
  function setExportFps(fps) {
    const v = Number(fps);
    if (!isFinite(v) || v < 1 || v > 120) return;
    _currentFps = v;
    updateFrameInfo();
  }
  window.__veSetFps = setExportFps;

  /** 当前序列总帧数（至少 1 帧） */
  function totalFrameCount() {
    const total = (state.previewMode === 'applied' && state.appliedDuration)
      ? state.appliedDuration
      : seqDuration();
    return Math.max(1, Math.round(total * getExportFps()));
  }

  /** 播放头所在帧号（1 基） */
  function currentFrameNumber() {
    const fps = getExportFps();
    const total = totalFrameCount();
    /* 用 floor：播放头在 0 ~ 1/fps 秒之间都算第 1 帧，
       这样「停下时显示的帧」= 该时刻画面所属的那一帧 */
    let f = Math.floor(state.playhead * fps) + 1;
    if (!isFinite(f) || f < 1) f = 1;
    if (f > total) f = total;
    return f;
  }

  function updateFrameInfo() {
    const el = $('veFrameInfo');
    if (!el) return;
    const cur = currentFrameNumber();
    const total = totalFrameCount();
    el.textContent = '第 ' + cur + ' / ' + total + ' 帧';
    /* 悬停能看到当前按什么帧率算的，排查「帧号对不上」时有据可查 */
    el.title = '按 ' + getExportFps() + ' fps 计算（跟随导出帧率）';
  }

  function updateTransport() {
    $('veCurTime').textContent = fmt(state.playhead);
    let total;
    if (state.previewMode === 'applied' && state.appliedDuration) {
      total = state.appliedDuration;
    } else {
      total = seqDuration();
    }
    $('veTotalTime').textContent = fmt(total);
    $('vePlayBtn').textContent = state.playing ? '❚❚' : '▶';
    updateFrameInfo();
  }

  /* ============================================================
   *  时间轴交互：点击定位 / 拖动播放头 / 拖动片段 / 裁剪
   * ============================================================ */
  function initTimelineInteractions() {
    const scroll = $('veTlScroll');
    const ruler = $('veRuler');
    const track = $('veTrack');

    /* ============================================================
     * ★ 时间轴交互先清掉「素材选中」
     * ------------------------------------------------------------
     * 冲突来源：素材区和时间轴各有一套选中态，
     *   而 Delete 键有两个独立监听，素材那个注册更早，
     *   只要 selectedBinId 非空就会抢走事件并删掉素材 ——
     *   用户在时间轴上按 Delete 想删片段，结果素材没了。
     *
     * 修法：只要在【时间轴区域】发生任何按下，就先清空素材选中。
     *   用捕获阶段挂在整个时间轴容器上，一次覆盖
     *   刻度尺 / 轨道 / 片段 / 滚动条 等所有子区域的交互，
     *   不必在每个分支里重复写。
     *   素材选中只会被「直接点素材」重新建立。
     * ============================================================ */
    const clearBinSelOnTimeline = () => {
      if (state.selectedBinId) {
        state.selectedBinId = null;
        renderBin();
      }
    };
    ['mousedown', 'pointerdown', 'touchstart'].forEach((evt) => {
      scroll.addEventListener(evt, clearBinSelOnTimeline, true);
    });
    /* 刻度尺在 scroll 内部，但为稳妥起见（结构若调整）也单独挂一次 */
    ruler.addEventListener('mousedown', clearBinSelOnTimeline, true);
    track.addEventListener('mousedown', clearBinSelOnTimeline, true);

    // 某点在时间轴上的秒数
    function xToTime(clientX) {
      const rect = scroll.getBoundingClientRect();
      const x = clientX - rect.left + scroll.scrollLeft;
      return Math.max(0, x / state.pxPerSec);
    }

    // ---- 点击刻度尺 / 轨道空白：移动播放头 ----
    ruler.addEventListener('mousedown', (e) => {
      e.preventDefault();
      /* 拖动期间标记 scrubbing：预览会合并降频 seek，
         避免高频 seek 把解码器打满导致整页卡顿。 */
      beginScrub();
      seekTo(xToTime(e.clientX));
      const move = (ev) => seekTo(xToTime(ev.clientX));
      const up = () => {
        endScrub();
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

    /* ---- 直接拖动播放头竖线 ----
       ------------------------------------------------------------
       以前播放头是 pointer-events:none，鼠标完全穿透，
       用户想抓住这条线拖动时，实际触发的是下面轨道的事件，
       表现为「拖不动」或「拖了却触发别的动作」。
       现在让它可以接收事件，并走和刻度尺一样的 scrubbing 流程。 */
    const playheadEl = $('vePlayhead');
    if (playheadEl) {
      playheadEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
    
        const sc = $('veTlScroll');
        const rect = sc ? sc.getBoundingClientRect() : null;
        if (!rect) return;
    
        /* 用鼠标在内容区里的绝对位置换算时间，
           不依赖播放头当前在哪，抓到哪就跳到哪 */
        const toTime = (clientX) => {
          const x = clientX - rect.left + (sc ? sc.scrollLeft : 0);
          return Math.max(0, x / state.pxPerSec);
        };
    
        beginScrub();
        seekTo(toTime(e.clientX));
    
        const move = (ev) => {
          ev.preventDefault();
          seekTo(toTime(ev.clientX));
        };
        const up = () => {
          endScrub();
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      });
    }

    // ---- 轨道上的交互 ----
    track.addEventListener('mousedown', (e) => {
      // 裁剪手柄
      const handle = e.target.closest('.ve-clip-handle');
      if (handle) {
        e.preventDefault();
        e.stopPropagation();
        const uid = handle.dataset.uid;
        const side = handle.dataset.side;
        startTrim(uid, side, e.clientX);
        return;
      }

      // 片段本体：选中 + 准备拖动排序
      const clipEl = e.target.closest('.ve-clip');
      if (clipEl) {
        e.preventDefault();
        const uid = clipEl.dataset.uid;
        state.selectedUid = uid;
        updateClipSelection();      // 只更新高亮，不重建 DOM
        startDrag(uid, e.clientX);
        return;
      }

      // 空白：移动播放头（拖动平移改用底部滚动条）
      seekTo(xToTime(e.clientX));
    });

    // ---- 从素材箱拖入 ----
    /* ============================================================
     * 平移时间轴
     * ------------------------------------------------------------
     * 用手势设计说明（踩过的坑）：
     *   之前用「右键拖动」平移，结果浏览器会弹上下文菜单，
     *   显示成「无效手势」，而且拖到轨道外松手还可能误触关闭。
     *   所以改成：
     *     · 空白处按住左键拖动 → 平移（最符合直觉）
     *     · Shift + 左键任意位置 → 平移
     *     · 中键拖动 → 平移
     *   并彻底禁用时间轴区域的右键菜单。
     * ============================================================ */
    function startPan(startX) {
      const sc = $('veTlScroll');
      if (!sc) return;
      const startScroll = sc.scrollLeft;
      sc.style.cursor = 'grabbing';
      document.body.style.cursor = 'grabbing';
      document.body.style.userSelect = 'none';

      const move = (ev) => {
        const dx = ev.clientX - startX;
        sc.scrollLeft = Math.max(0, startScroll - dx);
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        sc.style.cursor = '';
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    }

    /* Shift + 左键 / 中键 → 在任意位置平移（捕获阶段，抢在排序之前） */
    track.addEventListener('mousedown', (e) => {
      const isMiddle = (e.button === 1);
      const isShiftLeft = (e.button === 0 && e.shiftKey);
      if (isMiddle || isShiftLeft) {
        e.preventDefault();
        e.stopPropagation();
        startPan(e.clientX);
      }
    }, true);

    /* 禁用时间轴区域的右键菜单（避免「无效手势」和误操作） */
    const killCtxMenu = (e) => { e.preventDefault(); e.stopPropagation(); return false; };
    track.addEventListener('contextmenu', killCtxMenu);
    $('veTlScroll').addEventListener('contextmenu', killCtxMenu);
    $('veRuler').addEventListener('contextmenu', killCtxMenu);

    /* 光标提示：按住 Shift 时显示手掌 */
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Shift') {
        const t = $('veTrack');
        if (t) t.style.cursor = 'grab';
      }
    });
    document.addEventListener('keyup', (e) => {
      if (e.key === 'Shift') {
        const t = $('veTrack');
        if (t) t.style.cursor = '';
      }
    });

    // ---- 从素材箱拖入 ----
    /* ============================================================
     *  从素材箱拖入时间轴
     * ------------------------------------------------------------
     * ★ 命中区高亮：
     *   鼠标拖到轨道上方时，给整个时间轴加一圈高亮边框，
     *   让用户明确知道「这里可以放手」。
     *
     * 用 dragenter/dragleave + 计数器判断进出，
     * 因为 dragleave 会在子元素之间反复触发，
     * 直接监听会导致高亮闪烁。
     * ============================================================ */
    let _dragDepth = 0;   // 进入次数计数，归零才算真正离开
    
    function setDropHighlight(on) {
      const tl = document.querySelector('.ve-timeline');
      if (!tl) return;
      tl.classList.toggle('drop-target', !!on);
    }
    
    track.addEventListener('dragenter', (e) => {
      e.preventDefault();
      _dragDepth++;
      setDropHighlight(true);
    });
    
    track.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      /* 兜底：某些浏览器第一次 dragover 前不发 dragenter */
      if (!_dragDepth) { _dragDepth = 1; setDropHighlight(true); }
    });
    
    track.addEventListener('dragleave', (e) => {
      e.preventDefault();
      _dragDepth = Math.max(0, _dragDepth - 1);
      if (_dragDepth === 0) setDropHighlight(false);
    });
    
    track.addEventListener('drop', (e) => {
      e.preventDefault();
      _dragDepth = 0;
      setDropHighlight(false);
    
      const srcId = e.dataTransfer.getData('text/plain');
      if (!srcId || !srcById(srcId)) return;
    
      /* 根据落点决定插到第几个 */
      const t = xToTime(e.clientX);
      const starts = clipStarts();
      let atIndex = state.seq.length;
      for (let i = 0; i < starts.length; i++) {
        if (t < starts[i]) { atIndex = i; break; }
      }
      addToSequence(srcId, atIndex);
    });

    /* 拖拽取消 / 落到别处时也要清除高亮 */
    document.addEventListener('dragend', () => {
      _dragDepth = 0;
      setDropHighlight(false);
    });
    document.addEventListener('drop', () => {
      _dragDepth = 0;
      setDropHighlight(false);
    });
  }

  /** 拖动片段改变顺序 */
  /* ============================================================
   *  拖动片段改变顺序
   * ------------------------------------------------------------
   * 修复过一个真 bug：原先调用方先 renderAll() 再 startDrag(uid, x, clipEl)，
   * 但 renderAll 会重建整个 DOM，传进来的 clipEl 已脱离文档，
   * 于是 el.classList.add('dragging') 加在僵尸元素上 ——
   * 视觉上毫无反馈，用户完全感觉不到这个功能。
   *
   * 现在改成：
   *   · 用 uid 而不是元素引用
   *   · 拖动时显示「插入位置指示线」，即时反馈会落到哪
   *   · 松手才真正重排
   * ============================================================ */
  /* ============================================================
   *  拖动排序（带实时视觉反馈）
   * ------------------------------------------------------------
   * 之前的问题：AI 生成的片段名字几乎一样（只有末尾数字不同），
   * 颜色也一样，光靠松手后重排根本看不出发生了什么。
   *
   * 现在的做法：
   *   · 被拖的片段跟着鼠标横向移动，半透明 + 抬起阴影
   *   · 其他片段实时「让位」：根据目标位置平移它们的位置
   *   · 这样一眼就能看出「我要插到这里」和「它们被挤开了」
   *   · 松手才真正修改 seq 数组
   *
   * 关键：拖动过程中【不重建 DOM】，只改元素的 transform / left，
   * 保证 60fps 顺滑。
   * ============================================================ */
  function startDrag(uid, startX) {
    const startIdx = state.seq.findIndex(c => c.uid === uid);
    if (startIdx < 0) return;

    pushUndo();

    const track = $('veTrack');
    const scroll = $('veTlScroll');
    const rect = scroll.getBoundingClientRect();

    /* 收集所有片段元素，按 uid 索引 */
    const elMap = {};
    track.querySelectorAll('.ve-clip').forEach((el) => {
      elMap[el.dataset.uid] = el;
    });

    const dragEl = elMap[uid];
    if (!dragEl) return;

    /* 记录拖动前的布局 */
    const starts0 = clipStarts();
    const widths = state.seq.map(c => clipDuration(c));
    const dragW = widths[startIdx];

    dragEl.style.zIndex = '30';
    dragEl.style.opacity = '0.85';
    dragEl.style.boxShadow = '0 10px 30px rgba(0,0,0,0.6)';
    dragEl.style.transition = 'none';

    let targetIdx = startIdx;

    const applyPreview = (ev) => {
      const x = ev.clientX - rect.left + scroll.scrollLeft;
      const t = Math.max(0, x / state.pxPerSec);

      /* 被拖元素：跟着鼠标走（左边贴着指针中心） */
      const dragLeft = x - (dragW * state.pxPerSec) / 2;
      dragEl.style.left = dragLeft + 'px';

      /* 计算目标插入序号：用「指针时间」与各片段中线比较 */
      let idx = state.seq.length;
      for (let i = 0; i < starts0.length; i++) {
        if (i === startIdx) continue;
        const mid = starts0[i] + widths[i] / 2;
        if (t < mid) { idx = i; break; }
      }
      /* 修正：跨过自己时要补偿一位 */
      if (idx > startIdx) {
        /* 已经是「在 startIdx 之后插入」的语义，无需改动 */
      }
      targetIdx = idx;

      /* 其他元素让位：
         目标插在 targetIdx 之前；
         对每个非拖动片段，如果它需要被后移，就右移 dragW；
         如果需要前移，就左移 dragW。 */
      state.seq.forEach((c, i) => {
        if (i === startIdx) return;
        const el = elMap[c.uid];
        if (!el) return;

        let shift = 0;
        if (startIdx < targetIdx) {
          /* 往后拖：原本在 (startIdx, targetIdx) 之间的片段左移 */
          if (i > startIdx && i < targetIdx) shift = -dragW;
        } else if (startIdx > targetIdx) {
          /* 往前拖：原本在 [targetIdx, startIdx) 之间的片段右移 */
          if (i >= targetIdx && i < startIdx) shift = dragW;
        }

        el.style.transition = 'left 0.12s ease';
        el.style.left = ((starts0[i] + shift) * state.pxPerSec) + 'px';
      });
    };

    const move = (ev) => {
      /* 自动滚动：拖到边缘时滚动时间轴 */
      const margin = 40;
      if (ev.clientX < rect.left + margin) {
        scroll.scrollLeft = Math.max(0, scroll.scrollLeft - 12);
      } else if (ev.clientX > rect.right - margin) {
        scroll.scrollLeft = Math.min(scroll.scrollWidth, scroll.scrollLeft + 12);
      }
      applyPreview(ev);
    };

    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);

      /* 复位被拖元素的内联样式（renderAll 会重建，这里只是保险） */
      dragEl.style.zIndex = '';
      dragEl.style.opacity = '';
      dragEl.style.boxShadow = '';
      dragEl.style.transition = '';

      if (targetIdx !== startIdx && targetIdx !== startIdx + 1) {
        const moved = state.seq.splice(startIdx, 1)[0];
        const insertAt = targetIdx > startIdx ? targetIdx - 1 : targetIdx;
        state.seq.splice(insertAt, 0, moved);
      }
      renderAll();
    };

    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  /** 拖裁剪手柄改入点/出点 */
  function startTrim(uid, side, startX) {
    pushUndo();   // 裁剪前记录一次
    const c = state.seq.find(x => x.uid === uid);
    if (!c) return;
    const src = srcById(c.srcId);
    if (!src) return;

    const in0 = c.in;
    const out0 = c.out;
    const speed = c.speed || 1;

    const move = (ev) => {
      const dt = (ev.clientX - startX) / state.pxPerSec * speed;
      if (side === 'left') {
        let ni = in0 + dt;
        ni = Math.max(0, Math.min(ni, out0 - 0.1));
        c.in = ni;
      } else {
        let no = out0 + dt;
        no = Math.min(src.duration || no, Math.max(no, in0 + 0.1));
        c.out = no;
      }
      // 淡入淡出不能超过片段长度
      const dur = clipDuration(c);
      if (c.fade_in > dur) c.fade_in = dur;
      if (c.fade_out > dur) c.fade_out = dur;
      renderTimeline();
      renderProps();
      updateTransport();
    };

    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      renderAll();
    };

    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  /* ============================================================
   *  预览播放
   * ============================================================ */
  /** 找到播放头所在的片段 */
  function clipAtTime(t) {
    const starts = clipStarts();
    for (let i = state.seq.length - 1; i >= 0; i--) {
      const s = starts[i];
      const d = clipDuration(state.seq[i]);
      if (t >= s - 1e-6 && t < s + d) {
        return { clip: state.seq[i], start: s, local: t - s, index: i };
      }
    }
    return null;
  }

  function seekTo(t) {
    const _tot = (state.previewMode === 'applied' && state.appliedDuration) ? state.appliedDuration : seqDuration();
    state.playhead = Math.max(0, Math.min(_tot, t));
    updatePlayhead();
    updateTransport();
    syncPreviewToPlayhead();
    followPlayhead();
  }

  /* ============================================================
   *  拖动播放头的统一开始 / 结束
   * ------------------------------------------------------------
   * 三个入口（刻度尺、播放头本体、轨道空白）都用这一对函数，
   * 免得以后再加入口时漏设标志位。
   *
   * 为什么记 scrubbingApplied：
   *   「已应用」模式下滑动预览的代价最高（单一长视频反复 seek），
   *   拖动期间要额外做「暂停 + 降频 seek」，并且禁止视窗跟随。
   * ============================================================ */
  function beginScrub() {
    state.scrubbing = true;
    state.scrubbingApplied = (state.previewMode === 'applied' && !!state.appliedUrl);
    /* 拖动期间预览不应该继续播放：seek 和播放会抢同一个解码器 */
    if (state.currentVideo && !state.currentVideo.paused) {
      try { state.currentVideo.pause(); } catch (e) { }
    }
  }

  function endScrub() {
    const wasApplied = state.scrubbingApplied;
    state.scrubbing = false;
    state.scrubbingApplied = false;
    /* 松手：立刻精确 seek 到最终位置，不受节流影响 */
    _flushScrubNow(state.playhead);
    if (wasApplied && state.playing && state.currentVideo) {
      const p = state.currentVideo.play();
      if (p && p.catch) p.catch(() => { });
    }
  }

  /** 让预览窗显示播放头位置的画面 */
  /* ============================================================
   *  预加载相邻片源
   * ------------------------------------------------------------
   * 换片时新建 <video> 会有几百毫秒的加载空白。
   * 提前把「下一个片段用到的源」预读一下，切过去时通常已就绪。
   * 用离屏 <video> 只加载元数据 + 前几秒，不播放。
   * ============================================================ */
  const _preloaded = {};   // srcId -> <video>

  function preloadNeighbors() {
    const hit = clipAtTime(state.playhead);
    if (!hit) return;
    const idx = hit.index;

    // 当前片段剩余的片段（下一个/下下个）
    for (let k = idx + 1; k <= idx + 2 && k < state.seq.length; k++) {
      const src = srcById(state.seq[k].srcId);
      if (!src || _preloaded[src.id]) continue;
      try {
        const v = document.createElement("video");
        /* 有优化版就用优化版，拖动更流畅；没有就用原片 */
        v.src = src.previewUrl || src.url;
        v.muted = true;
        v.preload = "auto";
        v.playsInline = true;
        _preloaded[src.id] = v;
      } catch (e) { }
    }
  }

  /* 已应用模式的预览：单一视频源，按播放头 seek */
  function syncAppliedPreview() {
    const wrap = $('vePreview');
    const v = state.currentVideo;

    /* ★ 用 URL 判断是否换了片源，不能用固定字符串
       ------------------------------------------------------------
       之前把 currentSrcId 固定成 "__applied__"，第二次点「应用」时
       新结果的 URL 变了，但 id 还是 "__applied__"，于是不重建元素 ——
       预览还在放上一次的旧文件，播放头却按新时长推进，
       表现就是画面卡顿、声音断续。
       改成用 appliedUrl 本身作为身份标识，URL 一变就必定换源。 */
    const appliedId = 'applied::' + state.appliedUrl;
    const needNew = (!v || state.currentSrcId !== appliedId);

    if (needNew) {
      if (v) { try { v.pause(); } catch (e) { } }
      clearPreviewContent();   // 只清媒体，保留缩放浮层
      const nv = document.createElement('video');
      nv.src = state.appliedUrl;
      nv.muted = state.previewMuted;
      nv.volume = state.previewVolume;
      nv.playsInline = true;
      nv.setAttribute('playsinline', '');
      nv.preload = 'auto';
      nv.dataset.srcId = appliedId;
      wrap.appendChild(nv);
      ensureZoomOverlay();
      state.currentVideo = nv;
      state.currentSrcId = appliedId;
      _lastAppliedFilter = null;   // 换了新元素，滤镜要重新写一次
      state.appliedDuration = null;    // 等元数据到达后再填

      const onMeta = () => {
        if (state.currentVideo !== nv) return;   // 已经又换源了，放弃
        state.appliedDuration = isFinite(nv.duration) ? nv.duration : 0;
        try { nv.currentTime = Math.min(state.playhead, state.appliedDuration || 0); } catch (e) { }
        updateTransport();
        if (state.playing) {
          const pr = nv.play();
          if (pr && pr.catch) pr.catch(() => { });
        }
      };
      if (nv.readyState >= 1) onMeta();
      else nv.addEventListener('loadedmetadata', onMeta, { once: true });
      return;
    }

    /* 同一片源：只在偏差较大时纠正，避免频繁 seek 打断解码 */
    const drift = Math.abs((v.currentTime || 0) - state.playhead);

    /* ★ 拖动时不再逐帧 seek
       ------------------------------------------------------------
       以前拖动时容差压到半帧（1/48s），等于只要有位移就 seek。
       每次 seek 都要清解码缓冲、回解关键帧再送到目标帧，
       20 次/秒的硬 seek 会把解码器队列打满 ——
       表现为播放头跟得上鼠标，但整页掉帧、发粘。
       拖动时用户的目的是「大致定位」，容差放到 0.12s，
       真正的精确落点由松手时 endScrub() 里的 _flushScrubNow 保证。 */
    const tol = state.scrubbing
      ? 0.12
      : (state.playing ? 0.35 : 0.08);
    if (drift > tol) {
      if (state.scrubbing) {
        /* 拖动中：合并到定时器里降频执行，并发起新 seek 前先等上一次 seeked */
        _queueScrubSeekOnce(state.playhead);
      } else if (state.playing) {
        try { v.currentTime = state.playhead; } catch (e) { }
      } else {
        /* 非拖动的静态定位（点击轨道 / 快捷键）不值得互相打断：
           上一次 seek 未完成时直接跳过，下一帧会补上 */
        if (!_seekInFlight) {
          _seekInFlight = true;
          try {
            v.currentTime = state.playhead;
            _armSeekGuard();
          } catch (e) { _seekInFlight = false; }
        }
      }
    }

    if (state.playing) {
      if (v.paused && v.readyState >= 2) {
        const pr = v.play();
        if (pr && pr.catch) pr.catch(() => { });
      }
    } else {
      if (!v.paused) { try { v.pause(); } catch (e) { } }
    }
  }


  /* ============================================================
   *  拖动时的 seek 节流（合并最新目标 + 等上一次 seek 完成）
   * ------------------------------------------------------------
   * 为什么要节流：
   *   鼠标 mousemove 每秒能触发上百次，每次都直接 seek 的话，
   *   浏览器会把前一次的 seek 取消掉，结果是「多数请求白做、
   *   画面跳着更新」。拖得越快越严重。
   *
   * 为什么不能用「跳到关键帧」偷懒：
   *   用户的目的是【裁切定位】，必须看到连续变化的画面，
   *   跳到关键帧等于 10 秒一跳，完全没法判断下刀位置。
   *
   * 所以这里的做法是【合并】而不是【丢弃】：
   *   · 拖动期间只记录「最新目标时间」
   *   · 间隔到了才真正执行一次 seek
   *   · 每次执行用的都是当时最新位置，不会落后
   *
   * ★ 再加一条硬约束：上一次 seek 没完成（seeked 还没到）就绝不发新的。
   *   只靠定时器是不够的：高码率视频单次 seek 可能要 100ms 以上，
   *   定时器照样会往里塞，解码器队列越积越多。
   *   完成后再补发「最新目标」，这样画面既跟得上也不会积压。
   * ============================================================ */
  const SCRUB_SEEK_INTERVAL = 90;   // ms，约 11fps，够判断裁切位置
  let _scrubTimer = null;
  let _scrubTarget = null;
  let _seekInFlight = false;        // 已发出 seek，正在等 seeked

  function _flushScrubSeek() {
    _scrubTimer = null;
    const t = _scrubTarget;
    _scrubTarget = null;
    if (t === null) return;
    const v = state.currentVideo;
    if (!v || v.readyState < 1) return;

    /* 上一次 seek 还在路上：把目标留着，等 seeked 回调再来取 */
    if (_seekInFlight) {
      _scrubTarget = t;
      return;
    }

    _seekInFlight = true;
    try {
      v.currentTime = t;
      state.lastSeek = t;
      _armSeekGuard();
    } catch (e) {
      _seekInFlight = false;
    }
  }

  function _queueScrubSeekOnce(t) {
    _scrubTarget = t;
    if (_scrubTimer) return;      // 已经有定时器在等，只更新目标
    _scrubTimer = setTimeout(_flushScrubSeek, SCRUB_SEEK_INTERVAL);
  }

  /* seek 完成 → 如果拖动还在继续且目标变了，补发最新目标。
     这样松手前的最后位置不会丢，也不会在拖动中堆积多个 seek。

     ★ 必须有超时兜底：seeked 依赖元素仍在解码。
       如果期间换了片源、元素被移除，seeked 可能永远不来，
       那 _seekInFlight 就把后续所有定位永久卡死 ——
       表现成「播放头能拖、但画面再也不动」。
       超时到点就强制放行。 */
  let _seekGuardTimer = null;

  function _armSeekGuard() {
    if (_seekGuardTimer) clearTimeout(_seekGuardTimer);
    _seekGuardTimer = setTimeout(() => {
      _seekGuardTimer = null;
      _seekInFlight = false;
    }, 600);
  }

  function _clearSeekGuard() {
    if (_seekGuardTimer) { clearTimeout(_seekGuardTimer); _seekGuardTimer = null; }
  }

  document.addEventListener('seeked', (e) => {
    const v = state.currentVideo;
    if (!v || e.target !== v) return;
    _seekInFlight = false;
    _clearSeekGuard();
    if (state.scrubbing && _scrubTarget !== null && !_scrubTimer) {
      _scrubTimer = setTimeout(_flushScrubSeek, SCRUB_SEEK_INTERVAL);
    }
  }, true);

  /* 松手时立刻补一次，保证停在精确位置 */
  function _flushScrubNow(t) {
    if (_scrubTimer) { clearTimeout(_scrubTimer); _scrubTimer = null; }
    _scrubTarget = null;
    const v = state.currentVideo;
    if (!v || v.readyState < 1) return;
    _seekInFlight = true;
    try {
      v.currentTime = t;
      state.lastSeek = t;
      _armSeekGuard();
    } catch (e) {
      _seekInFlight = false;
    }
  }

  function syncPreviewToPlayhead() {
    /* ★ 已应用模式下，预览直接播处理结果，不再按时间轴切片段 */
    if (state.previewMode === 'applied' && state.appliedUrl) {
      syncAppliedPreview();
      return;
    }
    preloadNeighbors();
    const wrap = $('vePreview');
    const hit = clipAtTime(state.playhead);

    if (!hit) {
      if (state.currentVideo) {
        try { state.currentVideo.pause(); } catch (e) { }
      }
      clearPreviewContent('空隙（黑场）');
      state.currentVideo = null;
      state.currentSrcId = null;
      return;
    }

    const c = hit.clip;
    const src = srcById(c.srcId);
    if (!src) return;

    const srcTime = c.in + hit.local * (c.speed || 1);

    /* ============================================================
     * 预览切换片源
     * ------------------------------------------------------------
     * 这里踩过一个坑，逻辑必须写清楚：
     *
     * 本函数在 requestAnimationFrame 里每帧调用。
     * 早先的写法是「srcId 不同就重建 <video>」，重建后立刻 seek。
     * 但新元素还没加载出元数据时 seek 是无效的，下一帧再进来时
     * srcId 已相同，走到 else 分支又判断「时间差 > 0.08s」再次 seek ——
     * 结果每帧都在 seek，视频还没开始播就被打断，
     * 表现就是「第二个视频画面静止、声音断续」。
     *
     * 正确做法：
     *   1. 换片时记录「本片需要初始 seek」，只 seek 一次；
     *   2. 元数据没就绪前不再重复 seek；
     *   3. 播放中不主动 seek（除非偏差很大，比如用户拖动播放头）。
     * ============================================================ */
    const needNewSrc = (!state.currentVideo || state.currentSrcId !== src.id);

    if (needNewSrc) {
      if (state.currentVideo) {
        /* 彻底释放旧元素：只 pause 不解除 src 会让解码器一直占着，
           反复切片段后会越来越卡。 */
        try {
          state.currentVideo.pause();
          state.currentVideo.removeAttribute('src');
          state.currentVideo.load();
        } catch (e) { }
      }
      clearPreviewContent();   // 只清媒体，保留缩放浮层
      const v = document.createElement('video');
      /* ★ 与 preloadNeighbors() 保持一致：有代理版就用代理版
         ------------------------------------------------------------
         之前这里固定用 src.url（原始 blob），而预加载器用的是
         src.previewUrl || src.url，两者指向不同文件。

         更关键的是：原始文件是从 IndexedDB 取出的 blob: URL，
         播放 30 秒以上、码率较高的视频时，浏览器对这种「整块」
         blob 源的长时解码容易出现后续数据无法继续解出，
         表现为「播放到某处画面和声音都停住，但播放头还在走」。

         代理版是后端转码出的、可通过 /video-file/ 以 HTTP Range
         分块读取的版本，浏览器能按需缓冲，长视频播放稳定得多。 */
      v.src = src.previewUrl || src.url;
      v.muted = state.previewMuted;
      v.volume = state.previewVolume;
      v.playsInline = true;
      v.preload = 'auto';
      v.dataset.srcId = src.id;
      wrap.appendChild(v);
      refreshZoomOverlay();   // 有了内容就显示缩放浮层
      state.currentVideo = v;
      state.currentSrcId = src.id;
      _lastAppliedFilter = null;   // 换了新元素，滤镜要重新写一次
      state.pendingSeek = srcTime;      // 待执行的一次性 seek
      state.lastSeek = -1;

      const doInitialSeek = () => {
        if (state.currentVideo !== v) return;
        try { v.currentTime = srcTime; } catch (e) { }
        state.lastSeek = srcTime;
        state.pendingSeek = null;
        if (state.playing) {
          const pr = v.play();
          if (pr && pr.catch) pr.catch(() => { });
        }
      };

      if (v.readyState >= 1) {
        doInitialSeek();
      } else {
        v.addEventListener('loadedmetadata', doInitialSeek, { once: true });
      }
      return;
    }

    /* 同一片源内部：只在「偏差很大」时纠正
       播放中容差放宽到 0.35s —— 浏览器自己会顺着播，
       频繁微调反而会打断解码和音频。 */
    const v = state.currentVideo;
    if (!v) return;

    /* ★ 不再用 pendingSeek 阻断后续 seek
       ------------------------------------------------------------
       原逻辑是「pendingSeek 非空就直接 return」，本意是
       「元数据没就绪时别 seek，等 loadedmetadata 回调处理」。
    
       但这会出大问题：pendingSeek 只在 doInitialSeek 成功时才清空，
       而 doInitialSeek 里还有 `state.currentVideo !== v` 的早退分支。
       一旦那次回调被跳过，pendingSeek 就永远是旧值，
       之后【所有】拖动 seek 都被这行 return 掉 ——
       表现为播放头在动、画面却完全不动。
    
       实际约束只有一条：没有元数据时 seek 无效。
       直接判断 readyState 即可，不需要这个会卡死的标记。 */
    if (v.readyState < 1) return;   // 元数据都还没加载，seek 无意义
    if (state.pendingSeek !== null && state.pendingSeek !== undefined) {
      /* 元数据已就绪，补做那次初始 seek 并清掉标记 */
      try { v.currentTime = state.pendingSeek; } catch (e) { }
      state.lastSeek = state.pendingSeek;
      state.pendingSeek = null;
    }

    const cur = v.currentTime || 0;
    const drift = Math.abs(cur - srcTime);
    
    /* 容差：播放中放宽到 0.35s，避免频繁 seek 打断解码；
       静止时 0.08s（约 2 帧）。
       ★ 但拖动播放头时必须逐帧精确跟随 —— 否则每次拖动量
         小于 2 帧就会被这个容差跳过，表现为「拖几帧才动一下」。
         所以拖动时容差降到半帧，保证每次移动都真的 seek。 */
    const _frameDur = 1 / 24;
    const tol = state.scrubbing
      ? _frameDur * 0.5
      : (state.playing ? 0.35 : 0.08);
    
    if (drift > tol) {
      if (state.scrubbing) {
        /* 拖动中：合并到 50ms 一次，避免 seek 被浏览器互相取消 */
        _queueScrubSeekOnce(srcTime);
      } else {
        try { v.currentTime = srcTime; } catch (e) { }
        state.lastSeek = srcTime;
      }
    }

    /* 播放状态同步：
       暂停状态下拖动播放头，视频也应停在画面上。 */
    if (state.playing) {
      if (v.paused && v.readyState >= 2) {
        const pr = v.play();
        if (pr && pr.catch) pr.catch(() => { });
      }
    } else {
      if (!v.paused) {
        try { v.pause(); } catch (e) { }
      }
    }

    applyLiveFilter();   // 换了片段，重算滤镜
  }

  function togglePlay() {
    if (state.playing) { stopPlay(); return; }
    if (state.seq.length === 0) { toast('序列为空，先把素材拖到时间轴', 'error'); return; }
    const _tot0 = (state.previewMode === 'applied' && state.appliedDuration) ? state.appliedDuration : seqDuration();
    if (state.playhead >= _tot0 - 0.01) state.playhead = 0;
    startPlay();
  }

  function startPlay() {
    state.playing = true;
    state.playStart = state.playhead;
    state.lastTs = performance.now();
    $('vePlayBtn').textContent = '❚❚';
    syncPreviewToPlayhead();
    if (state.currentVideo) {
      const p = state.currentVideo.play();
      if (p && p.catch) p.catch(() => { });
    }
    tick();
  }

  function tick() {
    if (!state.playing) return;
    const now = performance.now();
    const dt = (now - state.lastTs) / 1000;
    state.lastTs = now;

    const _total = (state.previewMode === 'applied' && state.appliedDuration)
      ? state.appliedDuration : seqDuration();
    state.playhead = Math.min(_total, state.playhead + dt);
    updatePlayhead();
    updateTransport();
    syncPreviewToPlayhead();
    followPlayhead();   // 播放时让播放头保持在视窗内

    /* 视频是否真的在前进？停滞就立刻处理，
       否则播放头会一直空转（画面声音停了但进度条还在跑）。 */
    monitorVideoProgress();

    if (state.playhead >= _total - 1e-6) {
      stopPlay();
      return;
    }
    state.rafId = requestAnimationFrame(tick);
  }

  /* ============================================================
   *  播放停滞监控
   * ------------------------------------------------------------
   * 症状：长视频（如 31s@24fps）播放到某处后，
   *       播放头还在走，但画面和声音都停了。
   * 原因：播放头由 tick() 里的计时器推进，而画面/声音来自
   *       <video> 元素。两者相互独立 ——
   *       视频一旦因为解码/缓冲问题停住，tick 毫不知情，
   *       仍然按真实时间推播放头，于是出现「空转」。
   *
   * 处理：
   *   1) 记录上次观察到 currentTime 前进的时间点；
   *   2) 若播放中超过 STALL_MS 没有前进，判定为停滞；
   *   3) 尝试自动恢复（重新 play），多次失败则提示并暂停。
   * ============================================================ */
  const STALL_MS = 1500;
  let _lastVideoTime = -1;
  let _lastVideoAdvanceAt = 0;
  let _stallRetries = 0;
  /* 画面冻结检测：记录上次解码帧数与未增长起始时刻 */
  let _lastDecodedCount = -1;
  let _decodedStuckSince = 0;

  function monitorVideoProgress() {
    const v = state.currentVideo;
    if (!state.playing || !v) { _stallRetries = 0; _lastDecodedCount = -1; _decodedStuckSince = 0; return; }
    /* 拖动时不判定 */
    if (state.scrubbing) { _lastVideoAdvanceAt = performance.now(); return; }
    /* 还没加载好，交给别处处理 */
    if (v.readyState < 2) {
      if (!_lastVideoAdvanceAt) _lastVideoAdvanceAt = performance.now();
      return;
    }

    const t = v.currentTime;
    const now = performance.now();

    /* ---- 检测 B：时间在走，但解码帧数不增长 → 画面冻住 ----
       ------------------------------------------------------------
       主页预览窗出现过这种情况：currentTime 正常前进、各项指标正常，
       画面却停在一帧不动。只监控 currentTime 是发现不了的。
       这里用 webkitDecodedFrameCount 判断是否真有新帧解出，
       冻住时轻微 seek 强制浏览器重新提交画面到合成器。 */
    if (typeof v.webkitDecodedFrameCount === 'number') {
      if (v.webkitDecodedFrameCount !== _lastDecodedCount) {
        _lastDecodedCount = v.webkitDecodedFrameCount;
        _decodedStuckSince = now;
      } else if (_decodedStuckSince && now - _decodedStuckSince >= 2000) {
        _decodedStuckSince = now;
        console.warn('[play] 画面冻结（解码帧不增长），强制刷新', {
          currentTime: t, decoded: v.webkitDecodedFrameCount,
        });
        try {
          const t2 = Math.min(t + 0.05, (v.duration || t + 0.05) - 0.05);
          v.currentTime = t2;
          const p = v.play();
          if (p && p.catch) p.catch(() => { });
        } catch (e) { }
      }
    }

    if (Math.abs(t - _lastVideoTime) > 0.005) {
      _lastVideoTime = t;
      _lastVideoAdvanceAt = now;
      _stallRetries = 0;
      return;
    }

    if (!_lastVideoAdvanceAt) { _lastVideoAdvanceAt = now; return; }
    if (now - _lastVideoAdvanceAt < STALL_MS) return;

    /* ---- 判定为停滞 ---- */
    _lastVideoAdvanceAt = now;
    if (_stallRetries < 2 && !v.ended) {
      _stallRetries++;
      console.warn('[play] 视频停滞，尝试恢复', {
        currentTime: t,
        readyState: v.readyState,
        networkState: v.networkState,
        error: v.error ? v.error.code : null,
      });
      try {
        /* 部分情况下是元素被判为暂停：重新 seek 到播放头再播一次 */
        const target = state.playhead;
        v.currentTime = target;
        const p = v.play();
        if (p && p.catch) p.catch(() => { });
      } catch (e) { }
      return;
    }

    /* 恢复失败：明确告知用户，并停止播放，避免播放头空转误导 */
    const err = v.error ? ('，错误码 ' + v.error.code) : '';
    setStatus('播放中断：视频在 ' + t.toFixed(1) + 's 处无法继续解码' + err, 'error');
    toast('播放中断：视频在该位置无法继续解码，已暂停', 'error');
    stopPlay();
  }


  function stopPlay() {
    state.playing = false;
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = null;
    if (state.currentVideo) {
      try { state.currentVideo.pause(); } catch (e) { }
    }
    $('vePlayBtn').textContent = '▶';
  }

  /* ============================================================
   *  属性面板
   * ============================================================ */
  /* ============================================================
   *  右侧面板占位（没有选中片段时）
   * ------------------------------------------------------------
   * 以前这里只放一行「请选择片段」，面板看上去是空的。
   * 现在渲染全套参数组的【禁用副本】：结构、高度都和正常态一致，
   * 用户在选中前后看到的是同一块面板，不会突兀地变空。
   * ============================================================ */
  /* 只读的参数组副本：与真实面板结构一致，但不可交互 */
  function fillPropsGroupsReadonly(box, dur) {
    const mkRange = (title, specs) => {
      const g = document.createElement('div');
      g.className = 've-group';
      const t = document.createElement('div');
      t.className = 've-group-title';
      t.textContent = title;
      g.appendChild(t);
      specs.forEach((sp) => {
        const row = document.createElement('div');
        row.className = 've-row';
        const lb = document.createElement('span');
        lb.className = 've-label';
        lb.textContent = sp.label;
        const ctl = document.createElement('div');
        ctl.className = 've-control';
        const inp = document.createElement('input');
        inp.type = 'range';
        inp.min = sp.min; inp.max = sp.max; inp.step = sp.step;
        inp.value = sp.def !== undefined ? sp.def : sp.min;
        inp.disabled = true;
        inp.style.flex = '1';
        const val = document.createElement('span');
        val.style.cssText = 'width:44px;text-align:right;font-size:12px;color:var(--text-soft);';
        val.textContent = Number(inp.value).toFixed(sp.dec || 2) + (sp.unit || '');
        ctl.appendChild(inp);
        ctl.appendChild(val);
        row.appendChild(lb);
        row.appendChild(ctl);
        g.appendChild(row);
      });
      return g;
    };

    const mkSelect = (label, opts) => {
      const g = document.createElement('div');
      g.className = 've-group';
      const row = document.createElement('div');
      row.className = 've-row';
      const lb = document.createElement('span');
      lb.className = 've-label';
      lb.textContent = label;
      const ctl = document.createElement('div');
      ctl.className = 've-control';
      const sel = document.createElement('select');
      sel.disabled = true;
      sel.style.width = '100%';
      opts.forEach(([v, t]) => {
        const o = document.createElement('option');
        o.value = v; o.textContent = t;
        sel.appendChild(o);
      });
      ctl.appendChild(sel);
      row.appendChild(lb);
      row.appendChild(ctl);
      g.appendChild(row);
      return g;
    };

    box.appendChild(mkRange('时间', [
      { key: 'speed', label: '速度', min: 0.25, max: 4, step: 0.05, dec: 2, unit: 'x', def: 1 },
    ]));
    box.appendChild(mkRange('画面', [
      { key: 'brightness', label: '亮度', min: -0.5, max: 0.5, step: 0.01, dec: 2, def: 0 },
      { key: 'contrast', label: '对比度', min: 0.5, max: 2, step: 0.01, dec: 2, def: 1 },
      { key: 'saturation', label: '饱和度', min: 0, max: 2, step: 0.01, dec: 2, def: 1 },
    ]));
    box.appendChild(mkSelect('滤镜', [
      ['none', '无'], ['gray', '黑白'], ['sepia', '复古'],
      ['warm', '暖色'], ['cool', '冷色'], ['vivid', '鲜艳'], ['invert', '反色'],
    ]));
    box.appendChild(mkRange('淡入淡出', [
      { key: 'fade_in', label: '淡入', min: 0, max: 3, step: 0.1, dec: 1, unit: 's', def: 0 },
      { key: 'fade_out', label: '淡出', min: 0, max: 3, step: 0.1, dec: 1, unit: 's', def: 0 },
    ]));
    box.appendChild(mkRange('音量', [
      { key: 'gain', label: '增益', min: 0, max: 2, step: 0.05, dec: 2, unit: 'x', def: 1 },
      { key: 'afade_in', label: '声音淡入', min: 0, max: 3, step: 0.1, dec: 1, unit: 's', def: 0 },
      { key: 'afade_out', label: '声音淡出', min: 0, max: 3, step: 0.1, dec: 1, unit: 's', def: 0 },
    ]));
  }

  function renderPropsPlaceholder(box) {
    box.innerHTML = '';

    /* 顶部提示 */
    const hint = document.createElement('div');
    hint.className = 've-nosel';
    hint.style.cssText = 'padding:12px 10px 14px;';
    hint.innerHTML = '未选中片段<br>在时间轴上点选一个片段即可调整参数';
    box.appendChild(hint);

    /* 禁用态的伪片段：字段与真实片段一致，只是不参与编辑 */
    const durHint = 0;

    /* 复用一个只读容器，交给参数组渲染器填充 */
    const holder = document.createElement('div');
    holder.className = 've-props-ghost';
    box.appendChild(holder);

    try {
      fillPropsGroupsReadonly(holder, durHint);
    } catch (e) {
      /* 渲染失败不影响可用性 */
      console.warn('[面板占位] 渲染失败:', e);
    }

    holder.style.pointerEvents = 'none';
    holder.style.opacity = '0.45';
    holder.style.filter = 'grayscale(0.4)';
  }

  function renderProps() {
    const box = $('veProps');
    const c = selectedClip();
    if (!c) {
      /* 没有选中片段时，右侧面板【保持显示】全套参数，
         只是整体置灰禁用 —— 面板布局始终稳定，不会突然空掉。 */
      renderPropsPlaceholder(box);
      return;
    }
    const src = srcById(c.srcId);
    const dur = clipDuration(c);
    const srcDur = (src && src.duration) || c.out;

    box.innerHTML = '';

    // ---- 片段信息 ----
    const gInfo = document.createElement('div');
    gInfo.className = 've-group';
    gInfo.innerHTML =
      '<div class="ve-group-title">' + groupTitleHTML('片段') + '</div>' +
      '<div class="ve-row"><span class="ve-label">素材</span>' +
      '<div class="ve-control"><span style="font-size:12.5px;color:var(--text-soft);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' +
      esc(src ? src.name : '?') + '</span></div></div>' +
      '<div class="ve-row"><span class="ve-label">时长</span>' +
      '<div class="ve-control"><span style="font-size:13px;">' + dur.toFixed(2) + ' s</span></div></div>';
    box.appendChild(gInfo);

    // ---- 裁剪 ----
    /* 只保留变速（含保持音调）
       裁剪交给时间轴上的「分割 + 删除」，
       那两个操作直观得多，右侧再放入点/出点反而重复且难用。 */
    box.appendChild(makeRangeGroup('时间', [
      { key: 'gap', label: '前空隙', min: 0, max: 10, step: 0.1, dec: 1, unit: 's' },
      { key: 'speed', label: '变速', min: 0.25, max: 4, step: 0.05, dec: 2, unit: 'x' },
    ], c));

    /* 保持音调开关 */
    const gPitch = document.createElement('div');
    gPitch.className = 've-group';
    gPitch.style.marginTop = '-8px';
    const lblPitch = document.createElement('label');
    lblPitch.className = 've-check';
    lblPitch.title = '开启后用相位声码器变速，音调不变；关闭则音调随速度升降';
    const cbPitch = document.createElement('input');
    cbPitch.type = 'checkbox';
    cbPitch.checked = (c.keep_pitch !== false);
    cbPitch.addEventListener('change', () => {
      c.keep_pitch = cbPitch.checked;
    });
    lblPitch.appendChild(cbPitch);
    lblPitch.appendChild(document.createTextNode('变速保持音调'));
    gPitch.appendChild(lblPitch);
    box.appendChild(gPitch);

    // ---- 画面 ----
    box.appendChild(makeRangeGroup('画面', [
      { key: 'brightness', label: '亮度', min: -0.5, max: 0.5, step: 0.01, dec: 2 },
      { key: 'contrast', label: '对比度', min: 0.5, max: 2, step: 0.01, dec: 2 },
      { key: 'saturation', label: '饱和度', min: 0, max: 2, step: 0.01, dec: 2 },
    ], c));

    // 滤镜
    const gPreset = document.createElement('div');
    gPreset.className = 've-group';
    gPreset.innerHTML = '<div class="ve-group-title" style="border:none;padding:0;margin-bottom:8px;"></div>';
    const rowP = document.createElement('div');
    rowP.className = 've-row';
    rowP.innerHTML = '<span class="ve-label">滤镜</span>';
    const ctlP = document.createElement('div');
    ctlP.className = 've-control';
    const selP = document.createElement('select');
    [['none', '无'], ['gray', '黑白'], ['sepia', '复古'], ['warm', '暖色'],
     ['cool', '冷色'], ['vivid', '鲜艳'], ['invert', '反色']].forEach(([v, t]) => {
      const o = document.createElement('option');
      o.value = v; o.textContent = t;
      if (c.preset === v) o.selected = true;
      selP.appendChild(o);
    });
    selP.addEventListener('change', () => { c.preset = selP.value; });
    ctlP.appendChild(selP);
    rowP.appendChild(ctlP);
    gPreset.appendChild(rowP);
    box.appendChild(gPreset);

    // ---- 淡入淡出 ----
    box.appendChild(makeRangeGroup('淡入淡出', [
      { key: 'fade_in', label: '淡入', min: 0, max: Math.min(3, dur), step: 0.1, dec: 1, unit: 's' },
      { key: 'fade_out', label: '淡出', min: 0, max: Math.min(3, dur), step: 0.1, dec: 1, unit: 's' },
    ], c));

    // 淡变颜色
    const gColor = document.createElement('div');
    gColor.className = 've-group';
    const rowC = document.createElement('div');
    rowC.className = 've-row';
    rowC.innerHTML = '<span class="ve-label">颜色</span>';
    const ctlC = document.createElement('div');
    ctlC.className = 've-control';
    const selC = document.createElement('select');
    [['black', '黑'], ['white', '白']].forEach(([v, t]) => {
      const o = document.createElement('option');
      o.value = v; o.textContent = t;
      if (c.fade_color === v) o.selected = true;
      selC.appendChild(o);
    });
    selC.addEventListener('change', () => { c.fade_color = selC.value; });
    ctlC.appendChild(selC);
    rowC.appendChild(ctlC);
    gColor.appendChild(rowC);
    box.appendChild(gColor);

    // ---- 音量 ----
    box.appendChild(makeRangeGroup('音量', [
      { key: 'gain', label: '增益', min: 0, max: 2, step: 0.05, dec: 2, unit: 'x' },
      { key: 'afade_in', label: '声音淡入', min: 0, max: Math.min(3, dur), step: 0.1, dec: 1, unit: 's' },
      { key: 'afade_out', label: '声音淡出', min: 0, max: Math.min(3, dur), step: 0.1, dec: 1, unit: 's' },
    ], c));

    // 静音
    const gMute = document.createElement('div');
    gMute.className = 've-group';
    const lbl = document.createElement('label');
    lbl.className = 've-check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!c.mute;
    cb.addEventListener('change', () => { c.mute = cb.checked; });
    lbl.appendChild(cb);
    lbl.appendChild(document.createTextNode('静音（不输出该段音频）'));
    gMute.appendChild(lbl);
    box.appendChild(gMute);
    /* ★ 底部操作区：重置 → 应用 → 提示
       ------------------------------------------------------------
       顺序很重要：resetWrap 必须先创建才能 appendChild，
       之前把它挂在定义之前，直接 ReferenceError 崩掉整个面板。 */
    const applyBar = document.createElement('div');
    applyBar.className = 've-apply-bar';

    /* ---- 1) 重置按钮（在应用上方，样式同「清空序列」）---- */
    const resetWrap = document.createElement('div');
    resetWrap.className = 've-reset-bar';
    const resetBtn = document.createElement('button');
    resetBtn.className = 've-btn';
    resetBtn.id = 'veResetClipBtn';
    resetBtn.title = '把该片段的画面与音量参数恢复默认';
    resetBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg> 重置';
    resetBtn.addEventListener('click', () => {
      pushUndo();
      const cc = selectedClip();
      if (!cc) return;
      /* 只重置可调参数，保留裁剪/变速/位置等结构性设置 */
      cc.brightness = 0;
      cc.contrast = 1.0;
      cc.saturation = 1.0;
      cc.preset = 'none';
      cc.fade_in = 0;
      cc.fade_out = 0;
      cc.fade_color = 'black';
      cc.gain = 1.0;
      cc.afade_in = 0;
      cc.afade_out = 0;
      cc.mute = false;
      renderAll();
      toast('已重置该片段的参数', 'ok');
    });
    resetWrap.appendChild(resetBtn);
    applyBar.appendChild(resetWrap);

    /* ---- 2) 应用按钮 ---- */
    const applyBtn = document.createElement('button');
    applyBtn.className = 've-apply';
    applyBtn.id = 'veApplyBtn';
    applyBtn.textContent = state.applying ? '处理中…' : '应用';
    /* ★ 用 isBusy() 而不是只看 applying：
       插帧（state.busy）进行中时，「应用」按钮也要灰掉，
       否则用户看到按钮可点、点了却没反应（被守卫拦下）。 */
    applyBtn.disabled = isBusy();
    applyBtn.addEventListener('click', () => runApply());
    applyBar.appendChild(applyBtn);

    /* ---- 3) 提示文字 ---- */
    const hint = document.createElement('div');
    hint.className = 've-apply-hint';
    hint.textContent = state.appliedUrl
      ? '当前预览为已处理结果，可继续调整后再应用'
      : '处理当前序列，处理完可直接预览效果';
    applyBar.appendChild(hint);

    box.appendChild(applyBar);
  }

  /* 属性面板分组标题用的小图标（Lucide 风格，与整体一致）
     —— 只加图标，不改颜色。 */
  const GROUP_ICONS = {
    // 片段：胶片
    '片段': '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;flex-shrink:0;"><rect x="2" y="2" width="20" height="20" rx="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="17" x2="22" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/></svg>',
    // 时间：时钟
    '时间': '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;flex-shrink:0;"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    // 画面：图像
    '画面': '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;flex-shrink:0;"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    // 淡入淡出：方形渐变
    '淡入淡出': '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;flex-shrink:0;"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 4v16"/><path d="M12 4v16" opacity="0.55"/><path d="M18 4v16" opacity="0.25"/></svg>',
    // 音量：喇叭
    '音量': '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block;flex-shrink:0;"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
  };

  /** 生成带图标的标题 HTML */
  function groupTitleHTML(title) {
    const icon = GROUP_ICONS[title] || '';
    return icon + '<span>' + title + '</span>';
  }

  /** 生成一组滑块 + 手写框 */
  function makeRangeGroup(title, specs, target) {
    const g = document.createElement('div');
    g.className = 've-group';
    const t = document.createElement('div');
    t.className = 've-group-title';
    t.innerHTML = groupTitleHTML(title);
    g.appendChild(t);

    specs.forEach((sp) => {
      const row = document.createElement('div');
      row.className = 've-row';

      const lab = document.createElement('span');
      lab.className = 've-label';
      lab.textContent = sp.label;

      const ctl = document.createElement('div');
      ctl.className = 've-control';

      const rng = document.createElement('input');
      rng.type = 'range';
      rng.min = sp.min; rng.max = sp.max; rng.step = sp.step;
      rng.value = target[sp.key];

      const box = document.createElement('input');
      box.type = 'number';
      box.className = 've-val';
      box.min = sp.min; box.max = sp.max; box.step = sp.step;
      box.value = Number(target[sp.key]).toFixed(sp.dec);

      const apply = (v, fromBox) => {
        v = Math.max(sp.min, Math.min(sp.max, v));
        v = Math.round(v / sp.step) * sp.step;
        v = Math.max(sp.min, Math.min(sp.max, v));
        target[sp.key] = v;
        rng.value = v;
        box.value = v.toFixed(sp.dec);
        /* 画面参数变化 → 实时滤镜预览 */
        if (['brightness', 'contrast', 'saturation', 'preset'].includes(sp.key)) {
          applyLiveFilter();
        }
        renderTimeline();
        updateTransport();
        // 裁剪/变速会改变片段长度，属性面板的 max 需要重算
        if (!fromBox && ['in', 'out', 'speed'].includes(sp.key)) {
          // 避免每帧重建面板（会打断拖动），只在松手后重建
        }
      };

      // 滑块拖动是连续操作：用 pointerdown 记一次快照，避免每帧都压栈
      let _rangeSnapshotTaken = false;
      rng.addEventListener('pointerdown', () => {
        pushUndo();
        _rangeSnapshotTaken = true;
      });
      rng.addEventListener('input', () => apply(parseFloat(rng.value)));
      box.addEventListener('focus', () => pushUndo(), { once: true });
      box.addEventListener('change', () => apply(parseFloat(box.value), true));

      ctl.appendChild(rng);
      ctl.appendChild(box);
      row.appendChild(lab);
      row.appendChild(ctl);
      g.appendChild(row);
    });

    return g;
  }

  /* ============================================================
   *  渲染到后端
   * ============================================================ */
  async function ensureUploaded(src) {
    const url = src.url || '';
    const isLocal = /^(blob:|data:)/i.test(url);
    if (!isLocal) return url;
    if (state.uploadedToken[src.id]) return state.uploadedToken[src.id];

    let blob;
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      blob = await resp.blob();
    } catch (e) {
      throw new Error('读取本地视频失败: ' + e.message);
    }
    if (!blob || blob.size === 0) throw new Error('视频内容为空');

    let up;
    try {
      up = await fetch(PROXY_BASE + '/video-upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(src.name || 'video.mp4'),
        },
        body: blob,
      });
    } catch (e) {
      throw new Error('连不上本地服务（127.0.0.1:8192），请确认服务已启动');
    }
    let data = {};
    try { data = await up.json(); } catch (e) { }
    if (!up.ok || !data.ok) throw new Error(data.error || ('上传失败 ' + up.status));
    state.uploadedToken[src.id] = data.token;
    return data.token;
  }

  let _progTimer = null;
  function startFakeProgress() {
    let p = 0;
    $('veProgress').classList.add('show');
    $('veProgressBar').style.width = '2%';
    _progTimer = setInterval(() => {
      p = Math.min(92, p + Math.random() * 5);
      $('veProgressBar').style.width = p.toFixed(0) + '%';
    }, 280);
  }
  function stopFakeProgress() {
    if (_progTimer) { clearInterval(_progTimer); _progTimer = null; }
    $('veProgressBar').style.width = '100%';
    setTimeout(() => {
      $('veProgress').classList.remove('show');
      $('veProgressBar').style.width = '0%';
    }, 500);
  }

  /* ============================================================
   *  互斥锁：应用 / 插帧 / 导出 不能同时进行
   * ------------------------------------------------------------
   * 原来的问题：
   *   · runApply 只置 state.applying，不置 busy；
   *   · runSimpleInterpolation 只看 state.busy，不看 applying。
   *   于是「应用进行中点插帧」能同时跑起来，后果是：
   *     - 状态栏文字与假进度条互相覆盖；
   *     - 插帧完成会整段替换 state.seq，而应用还在基于旧序列合成；
   *     - 应用完成又把预览切回旧结果，出现「时间轴是新的、预览是旧的」。
   *
   * 做法：
   *   1) isBusy() 统一判断，两类任务都看同一组标志；
   *   2) setBusy(true) 时把会改变序列或触发处理的按钮全部禁用，
   *      从交互层就杜绝并发（守卫只是第二道保险）。
   * ============================================================ */

  /** 是否正有耗时任务在跑（应用 / 插帧 / 导出等） */
  function isBusy() {
    return !!(state.busy || state.applying);
  }

  /** 被并发拦截时给用户一个明确反馈，而不是静默无响应 */
  function rejectWhileBusy() {
    toast('正在处理中，请等当前任务完成后再操作', 'error');
  }

  /* 处理期间需要禁用的控件：会改序列、会触发生成、或会切预览的 */
  const BUSY_DISABLE_IDS = [
    'veInterpBtn', 'veInterpMul', 'veInterpModel',   // 插帧
    'veSplitBtn', 'veDelClipBtn', 'veAddAllBtn',     // 改序列
    'veClearSeqBtn', 'veUndoBtn', 'veRedoBtn',       // 改序列 / 撤销
    'veSnapshotBtn', 'veLastFrameBtn',               // 取帧（要读预览）
  ];

  /** 统一刷新「处理中」时的控件可用性 */
  function refreshBusyControls() {
    const busy = isBusy();
    /* 导出 / 保存至图库：沿用原有规则（序列非空才可用），但处理中一律禁用 */
    const canExport = !busy && state.seq.length > 0;
    if ($('veSaveToLibBtn')) $('veSaveToLibBtn').disabled = !canExport;
    if ($('veRunBtn')) $('veRunBtn').disabled = busy;

    BUSY_DISABLE_IDS.forEach((id) => {
      const el = $(id);
      if (el) el.disabled = busy;
    });

    /* 应用按钮是动态生成的，单独同步禁用与文案 */
    const applyBtn = $('veApplyBtn');
    if (applyBtn) {
      applyBtn.disabled = busy;
      applyBtn.textContent = state.applying ? '处理中…' : (busy ? '请稍候…' : '应用');
    }

    /* 撤销/重做按钮本来由 updateUndoButtons 管，
       处理中强制禁用会更稳妥，结束后再让原逻辑恢复 */
    if (!busy && typeof updateUndoButtons === 'function') updateUndoButtons();
  }

  function setBusy(b) {
    state.busy = b;
    refreshBusyControls();
  }


  /* ============================================================
   *  「应用」：处理当前序列，并把结果作为预览源
   * ------------------------------------------------------------
   * 与「导出视频」共用同一套合成流程，区别只在处理完做什么：
   *   · 应用：  appliedUrl = 结果 → 预览切到结果 → 可以立刻看/听
   *   · 导出：  只给下载链接，预览仍是时间轴合成
   * ============================================================ */

  /** 合成序列，返回后端响应。onStatus 用于更新提示文字。 */
  /* ============================================================
   *  结果缓存：避免重复渲染
   * ------------------------------------------------------------
   * 「导出」和「保存至图库」在用户没点过「应用」时会自动渲染一次。
   * 渲染很贵（几秒到几分钟），所以记住「这份结果对应哪个序列」，
   * 序列没变就直接复用，不再重算。
   *
   * 序列一旦改动（pushUndo 会置 _seqDirty），缓存自然失效。
   * ============================================================ */
  function seqSignature() {
    return JSON.stringify(state.seq.map(c => [
      c.srcId, c.in, c.out, c.gap, c.speed, c.keep_pitch,
      c.brightness, c.contrast, c.saturation, c.preset,
      c.fade_in, c.fade_out, c.fade_color,
      c.gain, c.afade_in, c.afade_out, c.mute,
    ]));
  }

  /**
   * 确保有一份「当前序列」的渲染结果。
   * 已有且未过期就直接返回，否则渲染一次。
   */
  async function ensureRendered(onStatus) {
    const sig = seqSignature();
    if (state.lastUrl && state._lastSig === sig) {
      return state._lastResult;
    }
    const data = await renderSequence(onStatus);
    state.lastUrl = PROXY_BASE + data.url;
    state._lastSig = sig;
    state._lastResult = data;
    $('veSaveToLibBtn').disabled = false;
    return data;
  }

  /* ============================================================
   *  渲染结果缓存（含参数）
   * ------------------------------------------------------------
   * 「应用」「保存至图库」「导出」最终都落到同一个后端接口
   * /video-sequence，只是传入的 ops 不同。所以：
   *
   *   · 序列没变 + 渲染参数也没变  → 结果必然相同，可以复用；
   *   · 任一发生变化               → 必须重新渲染。
   *
   * 缓存键 = 序列签名 + 渲染参数签名。
   *   seqSignature() 覆盖片段的裁剪/变速/调色/淡入淡出等，
   *   opsKey 覆盖输出格式/帧率/尺寸/码率/CRF/音码率。
   *
   * 这样：
   *   · 应用后直接点导出，且导出参数与应用时一致 → 不再重渲
   *   · 导出参数改过（改了分辨率/码率/格式）    → 正常重渲
   *   · 应用后拖了片段再导出                    → 序列签名变了，重渲
   * ============================================================ */

  /** 把最终发给后端的 ops 提炼成稳定的缓存键 */
  function opsSignature(ops) {
    const keys = ['format', 'fps', 'width', 'height', 'video_bitrate',
      'crf', 'audio_bitrate', 'resize_mode'];
    const o = {};
    keys.forEach((k) => { if (ops[k] !== undefined) o[k] = ops[k]; });
    return JSON.stringify(o);
  }

  async function renderSequence(onStatus, exportCfg) {
    if (state.seq.length === 0) throw new Error('序列为空');

    const usedSrcIds = [...new Set(state.seq.map(c => c.srcId))];
    const tokenMap = {};
    for (let i = 0; i < usedSrcIds.length; i++) {
      const src = srcById(usedSrcIds[i]);
      if (!src) continue;
      if (onStatus) onStatus('上传素材 ' + (i + 1) + '/' + usedSrcIds.length + '…');
      tokenMap[src.id] = await ensureUploaded(src);
    }

    if (onStatus) onStatus('正在合成…');
    const clips = state.seq.map((c) => ({
      input: tokenMap[c.srcId] || '',
      in: c.in,
      out: c.out,
      gap: c.gap || 0,
      speed: c.speed || 1,
      keep_pitch: c.keep_pitch !== false,
      brightness: c.brightness,
      contrast: c.contrast,
      saturation: c.saturation,
      preset: c.preset,
      fade_in: c.fade_in,
      fade_out: c.fade_out,
      fade_color: c.fade_color,
      gain: c.gain,
      afade_in: c.afade_in,
      afade_out: c.afade_out,
      mute: c.mute,
    }));

    const firstSrc = srcById(state.seq[0].srcId);
    /* 导出参数：弹窗里用户选的，没传就用默认 */
    const ex = exportCfg || {};
    const ops = {
      format: ex.format || 'mp4',
      /* ★ 帧率来自弹窗（ex.fps），没传就用当前设定值。
         后端 video_edit.py 的规则是 ops.fps 优先，缺省才回退源帧率，
         所以这里必须显式传，否则不同源视频会导出不同帧率。 */
      /* ★ 帧率决定顺序：
           1. 跟随源模式 → 用源帧率（拿不到就退回当前生效值）
           2. 调用方显式传了 ex.fps → 用它
           3. 否则用工具栏当前生效值
         注意：跟随源时不能读 exportCfg.fps —— 那可能是切模式前
         残留的固定值，会把「跟随源」悄悄覆盖掉。 */
      fps: (function () {
        if (_fpsFollowSource) {
          const sf = normalizedSourceFps();
          if (sf > 0) return sf;
        }
        const v = Number(ex.fps);
        return (isFinite(v) && v >= 1 && v <= 120) ? v : getExportFps();
      })(),
      resize_mode: 'fit',       // 等比缩放 + 黑边，不拉伸
    };
    if (ex.w) ops.width = ex.w;
    if (ex.h) ops.height = ex.h;
    if (ex.videoBitrate && ex.videoBitrate !== 'auto') {
      ops.video_bitrate = Number(ex.videoBitrate);
    } else {
      ops.crf = (ex.crf !== undefined) ? ex.crf : 20;
    }
    if (ex.audioBitrate) ops.audio_bitrate = Number(ex.audioBitrate);
    /* ★ 应用（不传 exportCfg）时也补上相同的音频码率默认值
       ------------------------------------------------------------
       导出弹窗默认 128000，而「应用」之前不传这一项
       （后端用缺省值，通常也是 128000）。
       虽然实际产出相同，但 ops 字典的键不一样，
       缓存签名就对不上，导出时会重渲一遍。
       这里统一成同一个默认值，让两边签名一致。 */
    else ops.audio_bitrate = 128000;
    if (!ops.width && firstSrc && firstSrc.width) ops.width = firstSrc.width;
    if (!ops.height && firstSrc && firstSrc.height) ops.height = firstSrc.height;

    /* ---- 缓存命中检查：序列 + 参数都相同就直接复用 ----
       放在 ops 算完之后，因为要拿最终的 ops 做键。
       这样「应用」之后再导出（参数一致）不会重复渲染。 */
    const _cacheKey = seqSignature() + '|' + opsSignature(ops);
    if (state.lastUrl && state._lastResult && state._renderKey === _cacheKey) {
      console.log('[渲染缓存] 序列与参数均未变化，复用上次结果');
      if (onStatus) onStatus('复用上次渲染结果…');
      return state._lastResult;
    }

    let resp;
    try {
      resp = await fetch(PROXY_BASE + '/video-sequence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clips, ops }),
      });
    } catch (e) {
      throw new Error('连不上本地服务（127.0.0.1:8192），请确认服务已启动');
    }
    let data = {};
    try { data = await resp.json(); } catch (e) { }
    if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));

    /* 记录本次渲染的完整指纹（序列 + 参数），
       下次「应用/保存/导出」只要指纹一致就直接复用，不再重渲。 */
    state._renderKey = _cacheKey;
    return data;
  }

  async function runApply() {
    /* ★ 与应用/插帧互斥：任何耗时任务进行中都不允许再开一个 */
    if (isBusy()) { rejectWhileBusy(); return; }
    if (state.seq.length === 0) { toast('序列为空', 'error'); return; }

    state.applying = true;
    refreshBusyControls();     // 立即禁用相关按钮
    renderProps();
    startFakeProgress();
    setStatus('正在应用…');

    try {
      const data = await renderSequence((msg) => setStatus(msg));
      stopFakeProgress();

      state.appliedUrl = PROXY_BASE + data.url;
      state.lastUrl = state.appliedUrl;
      /* ★ 补上缓存标记，让「保存至图库」能复用应用结果
         ------------------------------------------------------------
         原来只设了 lastUrl，没设 _lastSig / _lastResult，
         于是 ensureRendered() 的缓存判断永远不命中，
         「应用」后再点「保存至图库」会把整条序列重渲一遍。
         （导出不走这里，它有自己的参数校验，见 renderSequence 的缓存键） */
      state._lastSig = seqSignature();
      state._lastResult = data;

      // 预览切到处理结果
      switchPreviewToApplied();

      setStatus('已应用：' + data.width + '×' + data.height + ' · ' +
        Number(data.duration).toFixed(2) + 's · 用时 ' + data.elapsed + 's', 'ok');
      toast('✅ 已应用，可直接预览', 'ok');
    } catch (e) {
      stopFakeProgress();
      setStatus('应用失败：' + e.message, 'error');
      toast('❌ ' + e.message, 'error');
    } finally {
      state.applying = false;
      refreshBusyControls();   // 恢复按钮
      renderProps();
    }
  }

  /** 把预览切到「已应用」的结果片源 */
  function switchPreviewToApplied() {
    if (!state.appliedUrl) return;

    /* 先彻底释放旧的预览元素：
       反复「应用」时若不释放，浏览器会积压多个解码器，
       表现为越用越卡、声音断续。 */
    releasePreviewElement();

    state.previewMode = 'applied';
    state.appliedDuration = null;
    state.playhead = 0;
    updatePlayhead();
    updateTransport();

    /* 先同步一次，让元素开始加载 */
    syncPreviewToPlayhead();

    /* 元数据到了就自动播放，用户立刻能看到效果 */
    const v = state.currentVideo;
    if (v) {
      const autoPlay = () => {
        if (state.currentVideo !== v) return;
        state.playing = true;
        state.lastTs = performance.now();
        $('vePlayBtn').textContent = '❚❚';
        const pr = v.play();
        if (pr && pr.catch) pr.catch(() => { });
        if (!state.rafId) tick();
      };
      if (v.readyState >= 1) autoPlay();
      else v.addEventListener('loadedmetadata', autoPlay, { once: true });
    }
  }

  /* ============================================================
   *  画布缩放：适应窗口 / 原始像素
   * ------------------------------------------------------------
   * 适应窗口：默认行为，视频等比缩放到可用空间内（不放大超过原尺寸）。
   * 原始像素：100% 显示，1 个画面像素 = 1 个屏幕像素，超出部分滚动查看。
   * 用 CSS 类 actual-size 切换，不改 DOM 结构。
   * ============================================================ */
  let _previewZoomMode = 'fit';   // 'fit' | 'actual'

  /* 两个图标：适应窗口 / 原始像素，切换时互换 */
  const ICON_FIT = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 15h18"/><path d="M8 12v6"/></svg>';
  const ICON_ACTUAL = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="1"/><path d="M3 9V3h6"/><path d="M21 15v6h-6"/></svg>';

  function setPreviewZoom(mode) {
    const wrap = $('vePreview');
    const btn = $('vePreviewZoomBtn');
    if (!wrap) return;

    _previewZoomMode = (mode === 'actual') ? 'actual' : 'fit';
    const isActual = _previewZoomMode === 'actual';
    wrap.classList.toggle('actual-size', isActual);

    if (btn) {
      btn.classList.toggle('active', isActual);
      btn.innerHTML = isActual ? ICON_FIT : ICON_ACTUAL;
      btn.title = isActual
        ? '当前：原始像素（100%）— 点击切回适应窗口'
        : '当前：适应窗口 — 点击切到原始像素（100%）';
    }

    if (isActual) { wrap.scrollTop = 0; wrap.scrollLeft = 0; }
  }

  function refreshZoomOverlay() {
    const zoom = $('vePreviewZoom');
    if (zoom) zoom.style.display = 'flex';   // 始终可见
  }

  function initPreviewZoom() {
    const wrap = $('vePreview');
    if (!wrap) return;
  
    /* ★ 用事件委托绑在预览区上，而不是直接绑按钮。
       ------------------------------------------------------------
       原因：预览区的内容（视频/空态）会被反复重建，
       如果浮层被意外重建，直接绑在按钮上的监听就丢了。
       委托到不会变的父容器上，永远有效。 */
    wrap.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('#vePreviewZoomBtn') : null;
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const next = (_previewZoomMode === 'actual') ? 'fit' : 'actual';
      setPreviewZoom(next);
    });
  
    setPreviewZoom('fit');
  }

  /* ★ 自愈：确保浮层存在。
     预览区偶尔会被 innerHTML 覆写（如加载失败分支），
     浮层可能被连带删除。这里按需重建。 */
  function ensureZoomOverlay() {
    const wrap = $('vePreview');
    if (!wrap) return;
    if (wrap.querySelector('#vePreviewZoom')) return;   // 还在，不用管
  
    const zoom = document.createElement('div');
    zoom.className = 've-preview-zoom';
    zoom.id = 'vePreviewZoom';
    const btn = document.createElement('button');
    btn.className = 've-zoom-btn';
    btn.id = 'vePreviewZoomBtn';
    btn.dataset.mode = 'fit';
    zoom.appendChild(btn);
    wrap.appendChild(zoom);
    setPreviewZoom(_previewZoomMode);
  }

  /* ============================================================
   *  清空预览内容（保留右下角缩放浮层）
   * ------------------------------------------------------------
   * 之前各处直接写 wrap.innerHTML = ''，
   * 会把浮层一起删掉 —— 表现就是「一播放按钮就没了」。
   * 这里统一只移除 video / img / 空态提示，浮层原位保留。
   * ============================================================ */
  function clearPreviewContent(emptyHtml) {
    const wrap = $('vePreview');
    if (!wrap) return;

    Array.from(wrap.children).forEach((ch) => {
      if (ch.id !== 'vePreviewZoom') ch.remove();
    });

    /* 需要显示空态提示时再补一个 */
    if (emptyHtml) {
      const d = document.createElement('div');
      d.className = 've-preview-empty';
      d.innerHTML = emptyHtml;
      wrap.insertBefore(d, wrap.firstChild);
    }
    ensureZoomOverlay();   // 万一浮层丢了，补回来
  }

  /** 释放预览元素，停止解码、断开数据源 */
  function releasePreviewElement() {
    const wrap = $('vePreview');
    if (state.rafId) { cancelAnimationFrame(state.rafId); state.rafId = null; }
    state.playing = false;
    const v = state.currentVideo;
    if (v) {
      try { v.pause(); } catch (e) { }
      try { v.removeAttribute('src'); v.load(); } catch (e) { }
    }
    state.currentVideo = null;
    state.currentSrcId = null;
    /* 旧元素的 seek 状态作废：它不会再触发 seeked，
       不清掉的话新元素的第一次定位会被误判为「还在 seek」而跳过 */
    _seekInFlight = false;
    _clearSeekGuard();
    _scrubTarget = null;
    if (_scrubTimer) { clearTimeout(_scrubTimer); _scrubTimer = null; }
    _lastAppliedFilter = null;
    if (wrap) {
      /* 只清预览元素，保留右下角的缩放浮层 */
      Array.from(wrap.children).forEach((ch) => {
        if (ch.id !== 'vePreviewZoom') ch.remove();
        /* 保留浮层，不隐藏（它自己会跟随预览区显示） */
      });
      wrap.classList.remove('actual-size');
    }
    $('vePlayBtn').textContent = '▶';
  }

  /** 回到时间轴预览（编辑态） */
  function switchPreviewToTimeline() {
    releasePreviewElement();
    state.previewMode = 'timeline';
    state.playhead = Math.min(state.playhead, seqDuration());
    updatePlayhead();
    updateTransport();
    syncPreviewToPlayhead();
  }


  /* ============================================================
   *  保存至图库
   * ------------------------------------------------------------
   * 主页和编辑器是两个窗口，用 IndexedDB 传递结果地址：
   *   写入 { id: "video_editor_result", data: JSON 字符串 }
   *   主页轮询这个键，读到就清理并把视频加进图库。
   * 与遮罩编辑器用的是同一套机制（MaskEditorDB / images）。
   * ============================================================ */
  /* ============================================================
   *  截图：把当前播放头位置那一帧存成图片送进图库
   * ------------------------------------------------------------
   * 用途：视频生成时可以用首帧 / 尾帧继续生成。
   *
   * ★ 为什么让后端截，而不是浏览器 canvas 截
   *   ----------------------------------------------------------
   *   浏览器方案：drawImage(video) → canvas.toBlob()
   *   问题：ComfyUI 的视频地址跨域，且响应头自相矛盾
   *         （Access-Control-Allow-Origin: * 与
   *          Access-Control-Allow-Credentials: true 不能同时生效），
   *         浏览器判定 canvas 被污染（tainted），
   *         toBlob 直接抛 SecurityError。
   *         从快照区拖进来的视频就是这种情况；
   *         从本地硬盘上传的 blob: 视频不受影响，所以之前时好时坏。
   *
   *   后端方案：把「哪个视频 + 哪个时间点」发给 /video-frame，
   *   由 PyAV 解码取帧，完全没有跨域概念，
   *   而且能精确 seek 到播放头的位置，不依赖当前显示的是哪一帧。
   * ============================================================ */
  async function captureFrameAt(targetTime, label) {
      if (isBusy()) { rejectWhileBusy(); return; }
  
      /* 不再要求 state.currentVideo 存在：截尾帧时预览可能还没建好，
         反正画面由后端按时间点解出来，与浏览器当前显示哪一帧无关。 */
      if (state.seq.length === 0) { toast('序列为空', 'error'); return; }
  
      /* 播放头所在的片段 */
      const hit = clipAtTime(targetTime);
      if (!hit) { toast((label || '当前') + '位置没有画面（可能是片段之间的空隙）', 'error'); return; }
  
      const c = hit.clip;
      const src = srcById(c.srcId);
      if (!src) { toast('找不到片源', 'error'); return; }
  
      /* 源视频内的时间点 = 片段入点 + 片段内偏移 × 速度 */
      const srcTime = c.in + hit.local * (c.speed || 1);
  
      setBusy(true);
      setStatus('正在截取画面…');
  
      try {
        /* 只传片段用到的颜色参数，让截图与预览一致 */
        const ops = {
          brightness: c.brightness || 0,
          contrast: (c.contrast === undefined ? 1 : c.contrast),
          saturation: (c.saturation === undefined ? 1 : c.saturation),
          preset: c.preset || 'none',
        };
  
        /* ★ 解析出后端能访问的输入引用
           ------------------------------------------------------------
           src.url 有两种可能：
             · blob: / data:  浏览器本地地址，后端完全访问不到
             · http(s) / 路径  后端能取到
           本地硬盘拖进来的视频是 blob:，直接发过去后端会报
           「download failed: host not allowed」。
           所以先把 blob 上传换成一个 token（复用 ensureUploaded，
           之前「应用」时如果已经传过就直接拿缓存）*/
        const inputRef = await ensureUploaded(src);
        
        const resp = await fetch(PROXY_BASE + '/video-frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            input: inputRef,
            time: srcTime,
            ops: ops,
          }),
        });
  
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || ('HTTP ' + resp.status));
        }
  
        const url = PROXY_BASE + data.url;
        const fname = data.url.split('/').pop();
  
        /* 交给主页加进图库 */
        const payload = {
          action: 'add_image',
          url: url,
          name: fname,
          width: data.width,
          height: data.height,
          createdAt: Date.now(),
        };
  
        await new Promise((resolve, reject) => {
          const req = indexedDB.open('MaskEditorDB', 1);
          req.onupgradeneeded = (ev) => {
            const db = ev.target.result;
            if (!db.objectStoreNames.contains('images')) {
              db.createObjectStore('images', { keyPath: 'id' });
            }
          };
          req.onerror = () => reject(req.error);
          req.onsuccess = (ev) => {
            const db = ev.target.result;
            const tx = db.transaction('images', 'readwrite');
            tx.objectStore('images').put({
              id: 'video_editor_result',
              data: JSON.stringify(payload),
              timestamp: Date.now(),
            });
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
          };
        });
  
        toast('✅ 已截图并加入图库（' + data.width + '×' + data.height + '）', 'ok');
        setStatus('已截取' + (label || '') + '画面（' + srcTime.toFixed(2) + 's 处），发送至图库', 'ok');
      } catch (e) {
        console.error('[截图] 失败:', e);
        setStatus('截图失败：' + e.message, 'error');
        toast('❌ 截图失败: ' + e.message, 'error');
      } finally {
        setBusy(false);
        stopFakeProgress();
      }
    }

  /* 截取播放头所在帧 */
  function captureCurrentFrame() {
    return captureFrameAt(state.playhead, '');
  }

  /* 截取整个时间轴的最后一帧
     ------------------------------------------------------------
     取「总时长 - 半帧」作为时间点：
       直接用总时长会落在序列末端之外，clipAtTime 返回 null；
     退半帧既保证落在最后一个片段内，又取到的是真正接近末帧的画面。*/
  function captureLastFrame() {
    if (state.seq.length === 0) { toast('序列为空', 'error'); return; }
    const total = seqDuration();
    if (total <= 0) { toast('时长异常，无法截取尾帧', 'error'); return; }
    const fps = getExportFps();        // 跟随导出帧率，保证退半帧的幅度与成片一致
    const t = Math.max(0, total - 0.5 / fps);
    return captureFrameAt(t, '尾帧');
  }



  /* ============================================================
   *  简易插帧（走 ComfyUI 官方工作流）
   * ------------------------------------------------------------
   * 这里【不包含任何插帧算法】——算法在 ComfyUI 官方节点里：
   *   FrameInterpolationModelLoader + FrameInterpolate（RIFE/FILM）
   * 本篇只负责数据连通：
   *   ① 把时间轴所有片段合成一个视频（复用 /video-sequence，与导出同一条路径，
   *      所以裁剪/变速/淡入淡出等语义完全一致）；
   *   ② 交给后端 /video-interp 注入工作流并执行；
   *   ③ 结果 URL 作为一个新素材加进【左侧素材区】（不落盘到图库）。
   *
   * 工作流文件在项目 workflows/frame-interpolation.json，
   * 后端按 class_type 定位 LoadVideo / PrimitiveInt / SaveVideo 并改写参数。
   * ============================================================ */
  async function runSimpleInterpolation() {
    /* ★ 与应用互斥：应用进行中（state.applying）也必须拦住，
       否则两边同时跑会一边替换序列、一边基于旧序列合成，结果互相覆盖。 */
    if (isBusy()) { rejectWhileBusy(); return; }
    if (state.seq.length === 0) { toast('序列为空，先把素材拖到时间轴', 'error'); return; }

    /* ---- 倍率 ---- */
    let mul = parseInt(($('veInterpMul') || {}).value, 10);
    if (!isFinite(mul)) mul = 2;
    if (mul < 2 || mul > 8) {
      toast('插帧倍数需在 2~8 之间', 'error');
      if ($('veInterpMul')) $('veInterpMul').value = Math.max(2, Math.min(8, mul));
      return;
    }

    /* ---- 模型 ---- */
    const modelSel = $('veInterpModel');
    const model = modelSel ? modelSel.value : '';
    if (!model) {
      toast('请选择插帧模型（需先把模型放进 ComfyUI/models/frame_interpolation）', 'error');
      return;
    }

    /* ============================================================
     * ★ 叠加插帧提示（防误操作）
     * ------------------------------------------------------------
     * 场景：时间轴上的素材本身已经是插帧产物（例如 ×2 = 48fps），
     * 用户再点一次插帧并选了 ×3，他心里的预期多半是「总倍率 3 倍」，
     * 但实际会变成 2×3 = 6 倍 —— 帧率暴涨、画质再多损失一轮，
     * 而且用户很难在看结果之前察觉。
     *
     * 所以这里在真正提交前，把「当前总倍率 / 本次倍率 / 叠加后总倍率」
     * 三个数一起摆出来，让用户明确确认。
     * ============================================================ */
    const prevCum = currentTimelineInterpCumulative();
    if (prevCum > 1) {
      const curFps = Math.round(sequenceSourceFps() || getExportFps() || 0);
      const finalCum = prevCum * mul;
      const finalFps = curFps > 0 ? Math.round(curFps * mul) : 0;
      const msg =
        '⚠️ 当前时间轴上的素材【已经插过帧】\n' +
        '  当前状态：总 ×' + prevCum + (curFps > 0 ? '（约 ' + curFps + 'fps）' : '') + '\n\n' +
        '  本次选择：×' + mul + '\n' +
        '  叠加结果：×' + prevCum + ' × ' + mul + ' = 【总 ×' + finalCum + '】' +
        (finalFps > 0 ? '（约 ' + finalFps + 'fps）' : '') + '\n\n' +
        (prevCum * mul > 8
          ? '⚠ 总倍数已超过 8，渲染会很慢且画质会明显下降\n\n'
          : '') +
        '· 点「确定」= 在现有基础上继续叠加\n' +
        '· 点「取消」= 不执行\n\n' +
        '如果你的本意是【总共 ' + mul + ' 倍】，\n' +
        '请先 Ctrl+Z 撤销回到原始素材，再点一次插帧。';
      if (!confirm(msg)) {
        setStatus('');
        return;
      }
    }

    setBusy(true);
    startFakeProgress();
    setStatus('正在合成时间轴…');

    try {
      /* ---- ① 合成时间轴（与导出完全同一路径） ---- */
      const usedSrcIds = [...new Set(state.seq.map(c => c.srcId))];
      const tokenMap = {};
      for (let i = 0; i < usedSrcIds.length; i++) {
        const src = srcById(usedSrcIds[i]);
        if (!src) continue;
        setStatus('上传素材 ' + (i + 1) + '/' + usedSrcIds.length + '…');
        tokenMap[src.id] = await ensureUploaded(src);
      }

      const clips = state.seq.map((c) => ({
        input: tokenMap[c.srcId] || '',
        in: c.in,
        out: c.out,
        gap: c.gap || 0,
        speed: c.speed || 1,
        keep_pitch: c.keep_pitch !== false,
        brightness: c.brightness,
        contrast: c.contrast,
        saturation: c.saturation,
        preset: c.preset,
        fade_in: c.fade_in,
        fade_out: c.fade_out,
        fade_color: c.fade_color,
        gain: c.gain,
        afade_in: c.afade_in,
        afade_out: c.afade_out,
        mute: c.mute,
      }));

      setStatus('正在合成时间轴…');
      const seqResp = await fetch(PROXY_BASE + '/video-sequence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clips,
          // 插帧前先按源规格合成，不做额外缩放，避免插帧前就损失画质
          ops: { format: 'mp4', crf: 18, fps: 0 },
        }),
      });
      const seqData = await seqResp.json();
      if (!seqResp.ok || !seqData.ok) {
        throw new Error(seqData.error || ('合成失败 HTTP ' + seqResp.status));
      }

      /* ---- ② 交给 ComfyUI 工作流 ---- */
      setStatus('正在插帧（×' + mul + '）…');
      const resp = await fetch(PROXY_BASE + '/video-interp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          video: seqData.url,
          multiplier: mul,
          model: model,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || ('插帧失败 HTTP ' + resp.status));
      }

      stopFakeProgress();

      /* ---- ③ 结果加进素材区，并【自动放到时间轴】 ----
         ------------------------------------------------------------
         为什么自动替换而不是只丢进素材区：
           插帧的价值就是「用上新帧」。如果只放进素材区，
           时间轴上还是原来的 24fps 片段，
           帧数显示不变、预览也没变化，用户会以为插帧没生效。
           自动替换后：时间轴 = 插帧结果 → 帧数翻倍、预览立即变顺滑，
           所见即所得。原素材仍保留在素材区，随时可以再放回去。 */
      const createdItem = addInterpolatedToBin(data, mul, model, prevCum * mul);
      applyInterpolatedToTimeline(createdItem);

      const outFps = data.fps ? Math.round(data.fps) : '?';
      setStatus('插帧完成：×' + mul + (prevCum > 1 ? '（累计 ×' + (prevCum * mul) + '）' : '')
        + ' · ' + outFps + 'fps · ' + (data.elapsed || 0) + 's');
      toast('插帧完成，已应用到时间轴', 'ok');
    } catch (e) {
      stopFakeProgress();
      setStatus('插帧失败');
      toast('插帧失败：' + (e && e.message ? e.message : e), 'error');
    } finally {
      setBusy(false);
    }
  }

  /**
   * 把插帧结果换到时间轴上（整段替换）。
   * 保留原片在素材区，用户可以随时再拖回来。
   */
  function applyInterpolatedToTimeline(srcItem) {
    if (!srcItem) return;

    const dur = Number(srcItem.duration) || 0;
    if (dur <= 0) {
      toast('插帧结果时长为 0，无法放到时间轴', 'error');
      return;
    }

    /* 先记录撤销点（把当前的旧序列存起来，用户可 Ctrl+Z 回到插帧前） */
    pushUndo();

    const uid = nextUid();
    state.seq = [{
      uid: uid,
      srcId: srcItem.id,
      in: 0,
      out: dur,
      gap: 0,
      speed: 1,
      keep_pitch: true,
      brightness: 0,
      contrast: 1,
      saturation: 1,
      preset: 'none',
      fade_in: 0,
      fade_out: 0,
      fade_color: 'black',
      gain: 1,
      afade_in: 0,
      afade_out: 0,
      mute: false,
    }];

    state.selectedUid = uid;
    state.playhead = 0;

    /* 序列换了，之前「应用」出来的合成结果就过期了，
       必须退回时间轴预览，否则预览还停在旧结果上（画面不动）。 */
    state.previewMode = 'timeline';
    state.appliedUrl = null;
    state.appliedDuration = null;
    state._seqDirty = false;
    state.lastUrl = null;
    state._lastSig = null;
    if (state.currentVideo) {
      try { state.currentVideo.pause(); } catch (e) { }
    }
    state.currentVideo = null;
    state.currentSrcId = null;

    /* 关键：新素材的帧率（48/96）要成为时间轴帧号的换算基准，
       这样「第 x / N 帧」立刻按插帧后的帧数显示。

       两种情况：
         · 跟随源模式：直接把实际帧率写进当前值即可，
           下拉框仍停在「跟随源」（它现在代表的正是这段插帧结果）。
         · 固定帧率模式：用户明确指定了导出帧率，不该被插帧结果改写，
           只提示一下差异，尊重用户的选择。 */
    if (_fpsFollowSource) {
      setExportFps(srcItem.srcFps || getExportFps());
    }
    syncFpsControlUI();

    renderAll();
    syncPreviewToPlayhead();
  }

  /**
   * 当前时间轴上素材的【累积插帧倍数】。
   * 没插过帧返回 1；插过则返回其记录的总倍率（如 2、4、6）。
   *
   * 判断依据是素材的 interp.cumulative；老数据没有该字段时，
   * 用 srcFps 与原始帧率的关系估算不出来（原始帧率已丢失），
   * 此时退回 multiplier 作为近似 —— 宁可多提示一次，也不要漏提示。
   */
  function currentTimelineInterpCumulative() {
    let cum = 1;
    for (const c of state.seq) {
      const src = srcById(c.srcId);
      if (!src || !src.interp) continue;
      const v = Number(src.interp.cumulative || src.interp.multiplier || 1);
      if (isFinite(v) && v > cum) cum = v;
    }
    return cum;
  }

  /** 把插帧结果作为一个新素材加入左侧素材区 */
  function addInterpolatedToBin(data, mul, model, cumulativeMul) {
    const id = 'src' + (uidCounter++);
    const url = PROXY_BASE + data.url;
    const item = {
      id: id,
      url: url,
      blobUrl: null,
      hasFile: false,
      name: '插帧×' + mul + ' · ' + (data.fps ? Math.round(data.fps) : '?') + 'fps',
      duration: data.duration || 0,
      width: data.width || 0,
      height: data.height || 0,
      /* 插帧产物已经是 48/96fps，导出时若选固定帧率会二次重采样，
         记下它自身的帧率，供「跟随源」正确取值 */
      srcFps: data.fps || 0,
      /* multiplier = 本次倍率；cumulative = 从原始素材算起的【总倍率】。
         叠加插帧时，用户容易把「本次倍率」误当成「总倍率」
         （比如在已×2 的素材上再选 ×3，实际变成 ×6），
         所以这里必须把总倍率记下来，供下一次点击时提示。 */
      interp: {
        multiplier: mul,
        cumulative: cumulativeMul || mul,
        model: model,
      },
    };

    state.bin.push(item);
    renderBin();

    /* 注意：这里【不】调用 refreshSourceFps()。
       原因：refreshSourceFps 会按「素材区最大帧率」改导出帧率，
       若素材区里同时有 24fps 原片和 48fps 插帧结果，
       就连预览原片时帧号也会变成 48 基准 —— 那是假帧号。
       帧率基准改由 applyInterpolatedToTimeline() 在真正把结果
       放到时间轴时按该素材的 fps 设置，语义才准确。 */
    return item;
  }

  /** 拉取 ComfyUI/models/frame_interpolation 下的模型列表 */
  async function loadInterpModels() {
    const sel = $('veInterpModel');
    if (!sel) return;
    try {
      const r = await fetch(PROXY_BASE + '/interp-models');
      const d = await r.json();
      const list = (d && d.models) || [];
      if (list.length === 0) {
        sel.innerHTML = '<option value="">（无可用模型）</option>';
        return;
      }
      const prev = sel.value;
      sel.innerHTML = list
        .map((m) => '<option value="' + m + '">' + m + '</option>')
        .join('');
      /* 尽量保留用户上次的选择；优先默认 rife */
      if (prev && list.indexOf(prev) >= 0) sel.value = prev;
      else {
        const rife = list.find((m) => /rife/i.test(m));
        sel.value = rife || list[0];
      }
    } catch (e) {
      sel.innerHTML = '<option value="">读取失败</option>';
    }
  }

  /* 保存至图库：没应用过就先自动应用 */
  async function saveToLibrary() {
    if (isBusy()) { rejectWhileBusy(); return; }
    if (state.seq.length === 0) { toast('序列为空', 'error'); return; }

    if (!window.opener) {
      toast('无法连接到主页，请从主页重新打开编辑器', 'error');
      return;
    }

    setBusy(true);
    try {
      const cached = (state.lastUrl && state._lastSig === seqSignature());
      setStatus(cached ? '正在发送至图库…' : '正在生成结果…');
      const data = await ensureRendered((msg) => setStatus(msg));
      if (!cached) stopFakeProgress();

      const payload = {
        action: 'add_video',
        url: state.lastUrl,
        name: '编辑_' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.mp4',
        duration: data.duration || seqDuration(),
        createdAt: Date.now(),
      };

      await new Promise((resolve, reject) => {
        const req = indexedDB.open('MaskEditorDB', 1);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains('images')) {
            db.createObjectStore('images', { keyPath: 'id' });
          }
        };
        req.onerror = () => reject(req.error);
        req.onsuccess = (ev) => {
          const db = ev.target.result;
          const tx = db.transaction('images', 'readwrite');
          tx.objectStore('images').put({
            id: 'video_editor_result',
            data: JSON.stringify(payload),
            timestamp: Date.now(),
          });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); reject(tx.error); };
        };
      });

      toast('✅ 已保存至图库', 'ok');
      setStatus(cached ? '已发送至图库（复用已有结果）' : '已生成结果并发送至图库', 'ok');
    } catch (e) {
      stopFakeProgress();
      setStatus('保存失败：' + e.message, 'error');
      toast('❌ 保存失败: ' + e.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  /* ============================================================
   *  导出设置弹窗
   * ------------------------------------------------------------
   * 要点：
   *   1. 分辨率可选预设或自定义，锁比例时自动算另一边
   *   2. 后端【等比缩放 + 黑边】，不会拉伸变形
   *   3. 码率可选预设或自定义；选「自动」则用 CRF 质量
   *   4. 实时预估文件大小 = (视频码率 + 音频码率) × 时长 / 8
   *   5. 保存位置用 File System Access API：
   *      用户选一次文件夹，之后记在 IndexedDB 里复用；
   *      Firefox 等不支持时自动退回普通下载。
   * ============================================================ */

  const EXPORT_PREFS_KEY = 'bluebox_video_export_prefs';

  /** 读取上次的导出设置 */
  function loadExportPrefs() {
    try {
      const s = localStorage.getItem(EXPORT_PREFS_KEY);
      return s ? JSON.parse(s) : {};
    } catch (e) { return {}; }
  }

  function saveExportPrefs(p) {
    try { localStorage.setItem(EXPORT_PREFS_KEY, JSON.stringify(p)); } catch (e) { }
  }

  /* ---- 目录句柄持久化（IndexedDB）---- */
  function idbPut(key, val) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('MaskEditorDB', 1);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains('images')) {
          db.createObjectStore('images', { keyPath: 'id' });
        }
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = (ev) => {
        const db = ev.target.result;
        const tx = db.transaction('images', 'readwrite');
        tx.objectStore('images').put({ id: key, data: val, timestamp: Date.now() });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  }

  function idbGet(key) {
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open('MaskEditorDB', 1);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains('images')) {
            db.createObjectStore('images', { keyPath: 'id' });
          }
        };
        req.onerror = () => resolve(null);
        req.onsuccess = (ev) => {
          const db = ev.target.result;
          try {
            const g = db.transaction('images', 'readonly').objectStore('images').get(key);
            g.onsuccess = () => { const r = g.result; db.close(); resolve(r ? r.data : null); };
            g.onerror = () => { db.close(); resolve(null); };
          } catch (e2) { db.close(); resolve(null); }
        };
      } catch (e) { resolve(null); }
    });
  }

  let _exportDirHandle = null;

  /* ---- 当前序列的原始尺寸 ---- */
  function seqNativeSize() {
    for (const c of state.seq) {
      const src = srcById(c.srcId);
      if (src && src.width && src.height) return { w: src.width, h: src.height };
    }
    return { w: 512, h: 768 };
  }

  /* ---- 导出参数状态 ---- */
  const exportCfg = {
    w: 0,            // 0 = 原始
    h: 0,
    lockRatio: true,
    videoBitrate: 'auto',
    crf: 20,
    audioBitrate: 128000,
    format: 'mp4',
    /* ★ 帧率默认跟随工具栏当前生效值，而不是写死 24
       ------------------------------------------------------------
       写死 24 会导致：用户把工具栏设成 30fps 后点「应用」，
       再点「导出」时 exporters 用 24 —— 两次渲染参数不同，
       缓存必然失效，白白重渲一遍（30fps 的序列渲染很贵）。
       这里改成取当前生效值，两边默认就对齐了。 */
    fps: getExportFps() || 24,
  };

  /** 根据码率与时长相算预估大小 */
  function estimateSizeMB() {
    const dur = seqDuration();
    const nat = seqNativeSize();
    const outW = exportCfg.w || nat.w;
    const outH = exportCfg.h || nat.h;

    let vBps;
    if (exportCfg.videoBitrate === 'auto') {
      /* CRF 模式没有精确公式，用经验近似：
         以 1080p/24fps/CRF20 ≈ 6Mbps 为基准，按像素数线性缩放，
         CRF 每 +6 约减半。 */
      const pixels = outW * outH;
      const base1080 = 1920 * 1080;
      const baseBps = 6 * 1e6;
      const pxRatio = pixels / base1080;
      const crfFactor = Math.pow(2, (20 - exportCfg.crf) / 6);
      vBps = baseBps * pxRatio * crfFactor;
    } else {
      vBps = Number(exportCfg.videoBitrate) || 0;
    }

    const aBps = Number(exportCfg.audioBitrate) || 0;
    const bytes = (vBps + aBps) * dur / 8;
    return bytes / (1024 * 1024);
  }

  function fmtSize(mb) {
    if (mb < 0.1) return (mb * 1024).toFixed(0) + ' KB';
    if (mb < 1024) return mb.toFixed(1) + ' MB';
    return (mb / 1024).toFixed(2) + ' GB';
  }

  function refreshEstimate() {
    const el = $('veEstimate');
    if (!el) return;
    const mb = estimateSizeMB();
    const dur = seqDuration();
    const nat = seqNativeSize();
    const outW = exportCfg.w || nat.w;
    const outH = exportCfg.h || nat.h;

    let bitrateShow;
    if (exportCfg.videoBitrate === 'auto') {
      bitrateShow = '自动（CRF ' + exportCfg.crf + '）';
    } else {
      bitrateShow = (Number(exportCfg.videoBitrate) / 1e6).toFixed(1) + ' Mbps';
    }

    el.innerHTML =
      '预计大小：<b>' + fmtSize(mb) + '</b><br>' +
      '<span style="font-size:11.5px;">' +
      outW + '×' + outH + ' · ' + dur.toFixed(1) + 's · 视频 ' + bitrateShow +
      ' · 音频 ' + (Number(exportCfg.audioBitrate) / 1000) + ' kbps</span>';

    /* 超过 2GB 提示一句（部分播放器/文件系统对超大文件不友好） */
    if (mb > 2000) {
      el.innerHTML += '<br><span class="warn">文件较大，建议降低码率或分辨率</span>';
    }
  }

  /** 打开导出弹窗 */
  function openExportModal() {
    if (state.seq.length === 0) { toast('序列为空', 'error'); return; }

    const nat = seqNativeSize();
    const prefs = loadExportPrefs();

    /* 恢复上次设置 */
    exportCfg.w = prefs.w || 0;
    exportCfg.h = prefs.h || 0;
    exportCfg.lockRatio = prefs.lockRatio !== false;
    exportCfg.videoBitrate = prefs.videoBitrate || 'auto';
    exportCfg.crf = prefs.crf || 20;
    exportCfg.audioBitrate = prefs.audioBitrate || 128000;
    exportCfg.format = prefs.format || 'mp4';
    /* 帧率：恢复上次选择，并同步到时间轴显示。
       注意主工具栏的下拉框是常驻的，由 initFpsControl() 单独同步，
       这里只保证 exportCfg.fps 与实际生效帧率一致。 */
    exportCfg.fps = (function () {
      const v = Number(prefs.fps);
      return (isFinite(v) && v >= 1 && v <= 120) ? Math.round(v) : 24;
    })();
    setExportFps(exportCfg.fps);

    $('veExpW').value = exportCfg.w || nat.w;
    $('veExpH').value = exportCfg.h || nat.h;
    $('veExpLockRatio').checked = exportCfg.lockRatio;
    $('veExpCrf').value = exportCfg.crf;
    $('veExpCrfVal').value = exportCfg.crf;
    $('veExpAudioBitrate').value = String(exportCfg.audioBitrate);
    $('veExpFormat').value = exportCfg.format;

    /* 名称：默认填一个带时间戳的名字，用户可改 */
    if ($('veExpName')) $('veExpName').value = _defaultExportName();
    _refreshNamePreview();

    /* 码率下拉 */
    const vbSel = $('veExpVideoBitrate');
    const vbCustom = $('veExpVideoBitrateCustom');
    if (exportCfg.videoBitrate === 'auto') {
      vbSel.value = 'auto';
      vbCustom.style.display = 'none';
    } else {
      const v = String(exportCfg.videoBitrate);
      if ([...vbSel.options].some(o => o.value === v)) {
        vbSel.value = v;
        vbCustom.style.display = 'none';
      } else {
        vbSel.value = 'custom';
        vbCustom.style.display = '';
        vbCustom.value = Math.round(Number(v) / 1000);
      }
    }

    markActiveResBtn();
    refreshEstimate();
    $('veExportModal').style.display = 'flex';
  }

  function closeExportModal() {
    $('veExportModal').style.display = 'none';
  }

  function markActiveResBtn() {
    const nat = seqNativeSize();
    $('veResGrid').querySelectorAll('.ve-res-btn').forEach((b) => {
      const w = Number(b.dataset.w), h = Number(b.dataset.h);
      const isOriginal = (w === 0 && h === 0);
      const match = isOriginal
        ? (!exportCfg.w && !exportCfg.h)
        : (exportCfg.w === w && exportCfg.h === h);
      b.classList.toggle('active', match);
    });
  }

  /** 锁比例时，根据改动的一边推算另一边 */
  function syncRatio(changed) {
    if (!exportCfg.lockRatio) return;
    const nat = seqNativeSize();
    const ratio = nat.w / nat.h;

    if (changed === 'w') {
      const w = Number($('veExpW').value) || 0;
      if (w > 0) {
        $('veExpH').value = Math.max(2, Math.round(w / ratio / 2) * 2);
      }
    } else {
      const h = Number($('veExpH').value) || 0;
      if (h > 0) {
        $('veExpW').value = Math.max(2, Math.round(h * ratio / 2) * 2);
      }
    }
  }

  /** 把当前帧率反映到主工具栏的下拉框（含自定义输入框显隐） */
  function syncFpsControlUI() {
    const sel = $('veFpsSelect');
    const custom = $('veFpsCustom');
    if (!sel) return;

    if (custom) custom.style.display = 'none';

    /* 跟随源模式：下拉停在「跟随源」，不显示自定义输入框 */
    if (_fpsFollowSource) {
      sel.value = 'source';
      return;
    }

    const fps = getExportFps();
    /* 是预设值就选中它，否则切到「自定义」并填数 */
    const hasOption = [...sel.options].some((o) => o.value === String(fps) && o.value !== 'source');
    if (hasOption) {
      sel.value = String(fps);
    } else {
      sel.value = 'custom';
      if (custom) {
        custom.style.display = '';
        custom.value = fps;
      }
    }
  }

  /** 应用一个固定帧率：写入 exportCfg、刷新时间轴帧号、同步界面 */
  function applyExportFps(v) {
    const n = Math.round(Number(v));
    if (!isFinite(n) || n < 1 || n > 120) return false;
    _fpsFollowSource = false;
    exportCfg.fpsMode = 'fixed';
    exportCfg.fps = n;
    setExportFps(n);              // 时间轴帧号立刻重算
    syncFpsControlUI();
    return true;
  }
  window.__veApplyFps = applyExportFps;

  /* ============================================================
   *  主工具栏：导出帧率下拉框
   * ------------------------------------------------------------
   * 放在缩放滑块旁边而不是导出弹窗里：
   *   帧率直接决定「第 xxx 帧」的换算，用户改动时应当立刻
   *   在时间轴上看到帧号变化，而不是等导出完才发现对不上。
   *
   * 选项：跟随源 / 24 / 25 / 30 / 50 / 60 / 自定义…
   *   「跟随源」用源视频自身的帧率，是最省心的默认值：
   *   导出帧率高于源帧率不会提升画质，只会多出一堆重复帧。
   * ============================================================ */
  function initFpsControl() {
    const sel = $('veFpsSelect');
    const custom = $('veFpsCustom');
    if (!sel) return;

    /* 恢复上次的选择：模式 + 数值 */
    try {
      const prefs = loadExportPrefs();
      _fpsFollowSource = (prefs.fpsMode || 'source') !== 'fixed';
      const v = Number(prefs.fps);
      if (isFinite(v) && v >= 1 && v <= 120) exportCfg.fps = Math.round(v);
    } catch (e) {
      _fpsFollowSource = true;
    }

    if (_fpsFollowSource) {
      applyFollowSourceFps();     // 有源帧率就用源帧率，没有先给 24
    } else {
      setExportFps(exportCfg.fps);
      syncFpsControlUI();
    }

    sel.addEventListener('change', () => {
      const v = sel.value;

      /* 跟随源：清除固定值，按源帧率重新套用 */
      if (v === 'source') {
        _fpsFollowSource = true;
        exportCfg.fpsMode = 'source';
        applyFollowSourceFps();
        return;
      }

      if (v === 'custom') {
        _fpsFollowSource = false;
        exportCfg.fpsMode = 'fixed';
        if (custom) {
          custom.style.display = '';
          custom.value = exportCfg.fps || getExportFps() || 24;
          custom.focus();
          custom.select();
        }
        return;
      }
      applyExportFps(v);
    });

    if (custom) {
      custom.addEventListener('input', () => {
        const n = Number(custom.value);
        /* 打一半（如输 120 时先出现 1）不急着应用，合法才生效；
           越界或为空时保持原值，等 blur 再收敛 */
        if (isFinite(n) && n >= 1 && n <= 120) {
          _fpsFollowSource = false;
          exportCfg.fpsMode = 'fixed';
          exportCfg.fps = Math.round(n);
          setExportFps(exportCfg.fps);
        }
      });
      custom.addEventListener('blur', () => {
        const n = Number(custom.value);
        if (!isFinite(n) || n < 1 || n > 120) {
          custom.value = exportCfg.fps || 24;   // 收敛回合法值
          if (custom.value) applyExportFps(custom.value);
        } else {
          applyExportFps(n);
        }
      });
    }
  }

  /** 绑定弹窗内所有交互 */
  function initExportModal() {
    $('veExportClose').addEventListener('click', closeExportModal);
    $('veExportCancel').addEventListener('click', closeExportModal);
    $('veExportModal').addEventListener('click', (e) => {
      if (e.target === $('veExportModal')) closeExportModal();
    });

    /* 分辨率预设 */
    $('veResGrid').addEventListener('click', (e) => {
      const b = e.target.closest('.ve-res-btn');
      if (!b) return;
      const w = Number(b.dataset.w), h = Number(b.dataset.h);
      const nat = seqNativeSize();
      if (w === 0 && h === 0) {
        exportCfg.w = 0; exportCfg.h = 0;
        $('veExpW').value = nat.w;
        $('veExpH').value = nat.h;
      } else {
        /* 预设分辨率也要按原比例适配，避免用户以为会变形 */
        exportCfg.w = w; exportCfg.h = h;
        $('veExpW').value = w;
        $('veExpH').value = h;
      }
      markActiveResBtn();
      refreshEstimate();
    });

    /* 手动改尺寸 */
    $('veExpW').addEventListener('input', () => {
      syncRatio('w');
      exportCfg.w = Number($('veExpW').value) || 0;
      exportCfg.h = Number($('veExpH').value) || 0;
      markActiveResBtn();
      refreshEstimate();
    });
    $('veExpH').addEventListener('input', () => {
      syncRatio('h');
      exportCfg.w = Number($('veExpW').value) || 0;
      exportCfg.h = Number($('veExpH').value) || 0;
      markActiveResBtn();
      refreshEstimate();
    });
    $('veExpLockRatio').addEventListener('change', (e) => {
      exportCfg.lockRatio = e.target.checked;
    });

    /* 视频码率 */
    $('veExpVideoBitrate').addEventListener('change', (e) => {
      const v = e.target.value;
      const custom = $('veExpVideoBitrateCustom');
      if (v === 'custom') {
        custom.style.display = '';
        custom.value = custom.value || 6000;
        exportCfg.videoBitrate = Number(custom.value) * 1000;
      } else {
        custom.style.display = 'none';
        exportCfg.videoBitrate = v;
      }
      /* 自动模式下 CRF 才有意义 */
      $('veQualityField').style.opacity = (v === 'auto') ? '1' : '0.45';
      $('veExpCrf').disabled = (v !== 'auto');
      $('veExpCrfVal').disabled = (v !== 'auto');
      refreshEstimate();
    });
    $('veExpVideoBitrateCustom').addEventListener('input', (e) => {
      exportCfg.videoBitrate = Number(e.target.value) * 1000;
      refreshEstimate();
    });

    /* CRF 联动 */
    $('veExpCrf').addEventListener('input', (e) => {
      exportCfg.crf = Number(e.target.value);
      $('veExpCrfVal').value = exportCfg.crf;
      refreshEstimate();
    });
    $('veExpCrfVal').addEventListener('change', (e) => {
      let v = Number(e.target.value) || 20;
      v = Math.max(14, Math.min(35, v));
      exportCfg.crf = v;
      $('veExpCrf').value = v;
      $('veExpCrfVal').value = v;
      refreshEstimate();
    });

    /* 音频码率 / 格式 */
    $('veExpAudioBitrate').addEventListener('change', (e) => {
      exportCfg.audioBitrate = Number(e.target.value);
      refreshEstimate();
    });
    /* 视频名称：实时预览最终文件名 */
    if ($('veExpName')) {
      $('veExpName').addEventListener('input', _refreshNamePreview);
      $('veExpName').addEventListener('change', _refreshNamePreview);
    }

    $('veExpFormat').addEventListener('change', (e) => {
      exportCfg.format = e.target.value;
    _refreshNamePreview();
    });

    /* 选择保存目录 */
    /* 选择保存目录
       ------------------------------------------------------------
       注意：浏览器不允许把「下载」等系统文件夹选为写入目标，
       会报「包含系统文件」。这不是我们的 bug，是安全限制。
       所以：不选目录 = 走普通下载（正好就是下载文件夹），
       只有想存到别的文件夹时才需要选。 */
    $('veExpChooseDir').addEventListener('click', async () => {
      if (!window.showDirectoryPicker) {
        toast('当前浏览器不支持选择目录，将保存到默认下载位置', 'error');
        return;
      }
      try {
        const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        _exportDirHandle = handle;
        await idbPut('video_export_dir', handle);
        $('veExpPath').textContent = handle.name + '（已记住）';
        $('veExpResetDir').style.display = '';
        toast('已记住保存目录：' + handle.name, 'ok');
      } catch (err) {
        if (err.name === 'AbortError') return;   // 用户主动取消，不打扰
        /* 选到了系统文件夹 / 无权限目录 */
        console.warn('选择目录失败:', err);
        toast('该文件夹不可选（浏览器限制），直接点「开始导出」就会存到默认下载位置', 'error');
        $('veExpPath').textContent = '浏览器默认下载目录';
        $('veExpResetDir').style.display = 'none';
      }
    });

    /* 重置为默认下载 */
    $('veExpResetDir').addEventListener('click', async () => {
      _exportDirHandle = null;
      try {
        const req = indexedDB.open('MaskEditorDB', 1);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains('images')) {
            db.createObjectStore('images', { keyPath: 'id' });
          }
        };
        req.onsuccess = (ev) => {
          const db = ev.target.result;
          try {
            const tx = db.transaction('images', 'readwrite');
            tx.objectStore('images').delete('video_export_dir');
            tx.oncomplete = () => db.close();
          } catch (e2) { db.close(); }
        };
      } catch (e) { }
      $('veExpPath').textContent = '浏览器默认下载目录';
      $('veExpResetDir').style.display = 'none';
      toast('已改回浏览器默认下载', 'ok');
    });

    /* 确认导出 */
    $('veExportConfirm').addEventListener('click', async () => {
      saveExportPrefs(exportCfg);
      closeExportModal();
      await runExport();
    });

    /* 恢复上次选过的目录 */
    (async () => {
      try {
        const h = await idbGet('video_export_dir');
        if (h && h.name) {
          _exportDirHandle = h;
          $('veExpPath').textContent = h.name + '（已记住）';
          $('veExpResetDir').style.display = '';
          /* 检查权限，过期就提示重新选择 */
          if (h.queryPermission) {
            const perm = await h.queryPermission({ mode: 'readwrite' });
            if (perm !== 'granted') {
              $('veExpPath').textContent = h.name + '（需重新授权）';
            }
          }
        }
      } catch (e) { }
    })();
  }

  /* ---- 执行导出 ---- */
  async function runExport() {
    if (isBusy()) { rejectWhileBusy(); return; }
    if (state.seq.length === 0) { toast('序列为空', 'error'); return; }

    setBusy(true);
    startFakeProgress();
    setStatus('正在导出…');

    try {
      const data = await renderSequence((msg) => setStatus(msg), exportCfg);
      stopFakeProgress();

      state.lastUrl = PROXY_BASE + data.url;
      $('veSaveToLibBtn').disabled = false;

      setStatus('导出完成：' + data.width + '×' + data.height + ' · ' +
        Number(data.duration).toFixed(2) + 's · 用时 ' + data.elapsed + 's', 'ok');

      /* 切到预览结果 */
      state.appliedUrl = state.lastUrl;
      switchPreviewToApplied();

      /* 下载 */
      await downloadToTarget(data);

    } catch (err) {
      stopFakeProgress();
      setStatus('导出失败：' + err.message, 'error');
      toast('❌ ' + err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  /** 下载到用户选的目录；不支持或不授权则退回普通下载 */
  /* ============================================================
   *  导出文件名
   * ------------------------------------------------------------
   * 面板里可以手动填写；留空或只填了空白就退回默认名。
   * 会剔除 Windows 文件名不允许的字符，避免写盘失败。
   * ============================================================ */
  function _defaultExportName() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return '视频_' + d.getFullYear()
      + pad(d.getMonth() + 1) + pad(d.getDate()) + '_'
      + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }

  function _sanitizeName(raw) {
    if (!raw) return '';
    let n = String(raw).trim();
    // 去掉扩展名（用户可能顺手带上 .mp4）
    n = n.replace(/\.(mp4|mkv|webm|mov|avi)$/i, '');
    // 去掉 Windows 非法字符
    n = n.replace(/[\\/:*?"<>|]/g, '');
    // 去掉首尾空白与点
    n = n.replace(/^[\s.]+|[\s.]+$/g, '');
    return n.slice(0, 80);
  }

  function _exportFilename() {
    const el = $('veExpName');
    const raw = el ? el.value : '';
    const clean = _sanitizeName(raw);
    return clean || _defaultExportName();
  }

  /* 名称预览 + 扩展名同步 */
  function _refreshNamePreview() {
    const preview = $('veExpNamePreview');
    const extEl = $('veExpNameExt');
    if (!preview) return;
    const ext = (exportCfg && exportCfg.format === 'mkv') ? 'mkv' : 'mp4';
    if (extEl) extEl.textContent = '.' + ext;
    preview.textContent = _exportFilename() + '.' + ext;
  }

  async function downloadToTarget(data) {
    const ext = exportCfg.format === 'mkv' ? 'mkv' : 'mp4';
    /* 文件名：用面板里填的名字，为空则退回默认 */
    const _customName = _exportFilename();
    const fname = _customName + '.' + ext;
    const url = state.lastUrl;

    /* 尝试写入用户选定目录 */
    if (_exportDirHandle) {
      try {
        let perm = 'granted';
        if (_exportDirHandle.queryPermission) {
          perm = await _exportDirHandle.queryPermission({ mode: 'readwrite' });
        }
        if (perm !== 'granted' && _exportDirHandle.requestPermission) {
          perm = await _exportDirHandle.requestPermission({ mode: 'readwrite' });
        }
        if (perm === 'granted') {
          const resp = await fetch(url);
          const blob = await resp.blob();
          const fh = await _exportDirHandle.getFileHandle(fname, { create: true });
          const w = await fh.createWritable();
          await w.write(blob);
          await w.close();
          toast('✅ 已保存到「' + _exportDirHandle.name + '」：' + fname, 'ok');
          setStatus('已保存：' + _exportDirHandle.name + '/' + fname, 'ok');
          return;
        }
      } catch (e) {
        console.warn('写入目录失败，退回普通下载:', e);
      }
    }

    /* 退回：普通下载到浏览器默认目录 */
    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast('已下载：' + fname, 'ok');
  }

  /* ============================================================
   *  初始化
   * ============================================================ */
  async function init() {
    /* 底部按钮图标（Lucide 风格，与主页一致） */
    const SVG_SAVE = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>';
    const SVG_DOWNLOAD = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

    // 底部动作条
    const bar = document.createElement('div');
    bar.className = 've-actions';
    bar.innerHTML =
      '<span class="ve-status" id="veStatus">就绪</span>' +
      '<button class="ve-btn primary" id="veSaveToLibBtn" disabled title="把编辑结果加入主页图库">' +
        SVG_SAVE + ' 保存至图库</button>' +
      '<button class="ve-btn primary" id="veRunBtn">' +
        SVG_DOWNLOAD + ' 导出视频</button>'
    document.querySelector('.ve-root').appendChild(bar);

    $('veRunBtn').addEventListener('click', openExportModal);
    $('veSaveToLibBtn').addEventListener('click', saveToLibrary);
    $('veCloseBtn').addEventListener('click', () => window.close());
    $('vePlayBtn').addEventListener('click', togglePlay);
    $('veToStartBtn').addEventListener('click', () => { stopPlay(); seekTo(0); });
    $('veUndoBtn').addEventListener('click', undo);
    $('veRedoBtn').addEventListener('click', redo);

    /* 预览音量 */
    $('veVolume').addEventListener('input', (e) => {
      state.previewVolume = parseFloat(e.target.value) / 100;
      if (state.previewVolume > 0 && state.previewMuted) {
        state.previewMuted = false;
        updateMuteBtn();
      }
      applyPreviewVolume();
    });
    $('veMuteBtn').addEventListener('click', () => {
      state.previewMuted = !state.previewMuted;
      updateMuteBtn();
      applyPreviewVolume();
    });
    $('veSplitBtn').addEventListener('click', splitAtPlayhead);
    $('veDelClipBtn').addEventListener('click', () => {
      if (state.selectedUid) removeClip(state.selectedUid);
      else toast('先选中片段', 'error');
    });
    $('veSnapshotBtn').addEventListener('click', captureCurrentFrame);

    /* ============================================================
     *  素材箱：全局交互
     * ------------------------------------------------------------
     *  · 点击空白处收起右键菜单
     *  · Delete / Backspace 删除当前选中的素材
     * ============================================================ */
    document.addEventListener('click', () => { hideBinContextMenu(); });
    document.addEventListener('contextmenu', (e) => {
      /* 点在其他地方就收起菜单 */
      if (_binMenuEl && !_binMenuEl.contains(e.target)) hideBinContextMenu();
    });
    window.addEventListener('scroll', hideBinContextMenu, true);
    
    document.addEventListener('keydown', (e) => {
      /* 输入框里按 Delete 是正常删字符，不能拦截 */
      const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.target && e.target.isContentEditable) return;

      if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedBinId) {
        /* ★ 这里不再用「时间轴有选中就让位」来判断 ——
           ------------------------------------------------------------
           那样会出问题：点素材前时间轴若有残留选中，Delete 会被
           时间轴抢走，表现为「先删时间轴、再按一次才删素材」。
           正确做法是让两种选中【互斥】：
             · 点素材 → 清 selectedUid（见 renderBin 里的 click 处理）
             · 点时间轴 → 清 selectedBinId（见 initTimelineInteractions）
           既然互斥成立，这里只需看 selectedBinId 即可，语义最直接。 */
        e.preventDefault();
        removeBinItem(state.selectedBinId);
      }
    });
    
    $('veLastFrameBtn').addEventListener('click', captureLastFrame);

    /* 简易插帧：调用 ComfyUI 官方插帧工作流 */
    if ($('veInterpBtn')) {
      $('veInterpBtn').addEventListener('click', runSimpleInterpolation);
      /* 模型列表来自后端扫描 ComfyUI/models/frame_interpolation */
      loadInterpModels();
      /* 倍率限制在 2~8：失焦时收敛非法值 */
      const mulEl = $('veInterpMul');
      if (mulEl) {
        mulEl.addEventListener('blur', () => {
          let v = parseInt(mulEl.value, 10);
          if (!isFinite(v)) v = 2;
          mulEl.value = Math.max(2, Math.min(8, v));
        });
      }
    }
    $('veClearSeqBtn').addEventListener('click', () => {
      if (state.seq.length > 0) pushUndo();
      state.seq = [];
      state.selectedUid = null;
      stopPlay();
      seekTo(0);
      renderAll();
    });
    $('veAddAllBtn').addEventListener('click', () => {
      if (state.bin.length > 0) pushUndo();
      if (state.bin.length === 0) return;
      state.bin.forEach(b => {
        const dur = b.duration || 2;
        const c = makeClip(b.id);
        c.in = 0; c.out = dur;
        state.seq.push(c);
      });
      renderAll();
      toast('已加入全部素材', 'ok');
    });

    $('veZoom').addEventListener('input', (e) => {
      const newPps = parseFloat(e.target.value);
      const oldPps = state.pxPerSec;
      if (!isFinite(newPps) || newPps <= 0) return;
      applyZoomKeepingPlayhead(newPps, oldPps);
    });

    /* 适应窗口：算出刚好放下整个序列的缩放，再夹到滑块范围内 */

    $('veFitBtn').addEventListener('click', () => {
      fitToWindow();
    });

    // 空格播放/暂停
    document.addEventListener('keydown', (e) => {
      /* Ctrl+Z 撤销 / Ctrl+Shift+Z 或 Ctrl+Y 重做 */
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
        return;
      }
      if (mod && (e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        redo();
        return;
      }
      if (mod && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        if (!state.busy) openExportModal();
        return;
      }
      if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
      if (e.key === 'Delete' && state.selectedUid) {
        e.preventDefault(); removeClip(state.selectedUid);
      }
    });

    const ok = await loadInput();
    /* ★ 标记「这个页面已经加载完并读入素材」
       ------------------------------------------------------------
       主页用它来确认自己打开的是【新页面】而不是被复用还没刷新的旧页面。
       覆盖值是本次素材的时间戳，主页可以据此判断是不是自己刚送的那一批。 */
    try {
        window._VE_READY = _handoffStamp || Date.now();
    } catch (e) { }
    updateZoomLabel();
    renderBin();
    initTimelineInteractions();
    initCustomScrollbar();
    initPreviewZoom();
    initFpsControl();      // ★ 主工具栏帧率下拉框（要在 renderAll 之前初始化，
                           //   这样首次渲染的帧号就用上了恢复后的帧率）
    initExportModal();
    renderAll();

    /* ★ 监听「主页又送来了新的一批素材」
       ------------------------------------------------------------
       主页用固定窗口名打开编辑器，窗口已存在时浏览器只会把它提到
       前面，页面不会重新加载 —— 里面仍是上一批素材。
       主页每次都会把新的 payload（带 createdAt）写进 sessionStorage，
       这里在窗口重新获得焦点时比对 createdAt：
       变了就说明是新的一批，重新加载素材。

       只比对 createdAt，避免用户切个窗口回来就把未保存的编辑清掉。 */
    (function watchHandoff() {
      let lastStamp = _handoffStamp;
      const check = async function () {
        let raw = null;
        try { raw = sessionStorage.getItem(HANDOFF_KEY); } catch (e) { return; }
        if (!raw) return;
        let p = null;
        try { p = JSON.parse(raw); } catch (e) { return; }
        const stamp = p && p.createdAt;
        if (!stamp || stamp === lastStamp) return;
        lastStamp = stamp;
        _handoffStamp = stamp;

        const nowOk = await loadInput();
        renderBin();
        renderAll();
        if (!nowOk) {
          $('vePreview').innerHTML =
            '<div class="ve-preview-empty">没有收到视频<br>' +
            '<span style="font-size:12.5px;">请回到主页选中视频后重新打开编辑器</span></div>';
        }
        toast('已切换到主页最新选中的视频', 'ok');
      };
      window.addEventListener('focus', check);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) check();
      });
    })();

    if (!ok) {
      $('vePreview').innerHTML =
        '<div class="ve-preview-empty">没有收到视频<br>' +
        '<span style="font-size:12.5px;">请回到主页选中视频后重新打开编辑器</span></div>';
    }
  }

  /* ============================================================
   * ★ 界面音效（与主页 / 链路图 / 遮罩编辑器共用 ui-sound.js）
   * ------------------------------------------------------------
   *  按「功能语义」选音色，不按页面选 —— 同一个动作在任何页面
   *  听起来都应该一样：
   *
   *    ve-btn（普通按钮）    → click
   *    ve-btn primary（主操作）→ toggle（略重一点）
   *    ve-btn warn（危险）   → 不响（如删除，交给后续的确认流程）
   *    导出完成 / 失败       → success / error
   *    打开 / 关闭弹层       → open / close
   *    选中时间轴片段        → select
   *
   *  用事件委托挂在 document 上，避免给几十个动态按钮逐个绑定。
   *  所有调用都 try/catch 包裹：音效绝不该影响视频编辑主流程。
   * ============================================================ */
  function _sfx(kind) {
    try { if (window.UiSound) window.UiSound.play(kind); } catch (e) { }
  }

  (function initVideoEditorSounds() {
    if (!window.UiSound) return;

    document.addEventListener('pointerdown', function (ev) {
      try {
        if (ev.button !== 0) return;
        const t = ev.target;
        if (!t || !t.closest) return;

        /* 输入框里打字不发声 */
        if (t.closest('input[type=text], input[type=search], input[type=number], textarea, [contenteditable="true"]')) {
          return;
        }
        /* 视频元素自带的控制条不发声 */
        if (t.closest('video')) return;

        const btn = t.closest('.ve-btn, .ve-res-btn, .ve-scrollbar-btn, .ve-zoom-btn, button, [role="button"]');
        if (!btn) return;
        if (btn.disabled) return;

        /* 危险操作（删除类）不发声：
           这些按钮点下去通常还会弹确认框，两声叠在一起很吵，
           而且「删除」本身不该有愉悦的反馈音。 */
        if (btn.classList.contains('warn') || btn.classList.contains('danger')) return;

        /* 主操作按钮（导出等）用 toggle，比普通 click 略重，暗示「这是个大事」 */
        if (btn.classList.contains('primary')) {
          _sfx('toggle');
        } else {
          _sfx('click');
        }
      } catch (e) { }
    }, true);

    /* 时间轴片段选中：点击 .ve-clip 之类的元素时给 select 音。
       具体类名在 timeline 里定义，这里用属性/结构判断更稳妥：
       有任何带 data-clip-id 或被 .selected 标记的元素都算。 */
    document.addEventListener('click', function (ev) {
      try {
        const t = ev.target;
        if (!t || !t.closest) return;
        const clip = t.closest('.ve-clip, [data-clip-id]');
        if (!clip) return;
        /* 拖动片段时不发声（mousemove 会连续触发） */
        if (window._veDragging) return;
        _sfx('select');
      } catch (e) { }
    }, true);
  })();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
