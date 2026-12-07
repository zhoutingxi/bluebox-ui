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

  /** 把当前选中片段的滤镜应用到预览元素（仅当预览的就是该片段） */
  function applyLiveFilter() {
    const wrap = $('vePreview');
    if (!wrap) return;

    /* 预览区里可能是 <video>（视频）也可能是 <img>（图片素材） */
    const el = state.currentVideo || wrap.querySelector('video, img');
    if (!el) return;

    const c = selectedClip();
    if (!c) { el.style.filter = ''; return; }

    /* 只有「预览的正是这个片段」时才应用，避免张冠李戴 */
    if (c.srcId !== state.currentSrcId) { el.style.filter = ''; return; }

    el.style.filter = clipFilterStyle(c);
    el.style.transition = 'filter .08s linear';
  }

  /** 清除预览上的滤镜（切走/停止时用） */
  function clearLiveFilter() {
    const v = state.currentVideo;
    if (v) v.style.filter = '';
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
  function renderBin() {
    const box = $('veBin');
    box.innerHTML = '';
    if (state.bin.length === 0) {
      box.innerHTML = '<div style="color:var(--text-ghost);font-size:12.5px;padding:8px;">无素材</div>';
      return;
    }

    state.bin.forEach((b) => {
      const d = document.createElement('div');
      d.className = 've-bin-item';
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

      box.appendChild(d);
    });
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
    renderAll();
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

  function splitAtPlayhead() {
    const c = selectedClip();
    if (!c) { toast('先选中一个片段', 'error'); return; }
    const starts = clipStarts();
    const idx = state.seq.findIndex(x => x.uid === c.uid);
    const start = starts[idx];
    const dur = clipDuration(c);
    const local = state.playhead - start;

    if (local <= 0.05 || local >= dur - 0.05) {
      toast('播放头不在片段内部', 'error');
      return;
    }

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
    $('veSeqInfo').textContent = state.seq.length + ' 个片段 · ' + seqDuration().toFixed(1) + 's';
    /* 序列变化会影响「导出/保存」是否可用 */
    if (typeof setBusy === 'function') setBusy(state.busy);
  }

  /** 更新「缩放 xx px/s」文字 */
  function updateZoomLabel() {
    const el = $('veZoomLabel');
    if (el) el.textContent = '缩放 ' + Math.round(state.pxPerSec) + 'px/s';
  }

  /** 缩放到刚好显示整个序列（无滚动） */
  function fitToWindow() {
    const scroll = $('veTlScroll');
    if (!scroll) return;

    const total = seqDuration();
    if (total <= 0) return;

    /* 留一点余量：右边留 40px，避免最后一块贴边 */
    const availW = scroll.clientWidth - 48;
    if (availW <= 0) return;

    let px = availW / total;

    /* 夹到滑块范围内（2~800）*/
    const slider = $('veZoom');
    const lo = parseFloat(slider.min);
    const hi = parseFloat(slider.max);
    px = Math.max(lo, Math.min(hi, px));

    state.pxPerSec = px;
    slider.value = px;
    updateZoomLabel();
    renderTimeline();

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

    /* 不需要滚动时整条隐藏 */
    if (maxScroll <= 1) {
      sb.style.display = 'none';
      return;
    }
    sb.style.display = 'flex';

    const trackW = track.clientWidth;
    if (trackW <= 0) return;

    /* 滑块宽度 = 可视比例，最小 40px 保证可抓 */
    const ratio = viewW / contentW;
    const thumbW = Math.max(40, Math.round(trackW * ratio));
    const travel = Math.max(0, trackW - thumbW);
    const left = maxScroll > 0 ? (sc.scrollLeft / maxScroll) * travel : 0;

    thumb.style.width = thumbW + 'px';
    thumb.style.left = left + 'px';

    /* 箭头到达边界时置灰 */
    if (btnL) btnL.classList.toggle('disabled', sc.scrollLeft <= 0);
    if (btnR) btnR.classList.toggle('disabled', sc.scrollLeft >= maxScroll - 1);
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
    const scrollW = ($('veTlScroll') || {}).clientWidth || 400;
    const width = Math.max(scrollW, total * state.pxPerSec + 40);
    inner.style.width = width + 'px';

    // ---- 刻度尺 ----
    ruler.innerHTML = '';
    // 选择合适的主刻度间隔
    const targets = [1, 2, 5, 10, 15, 30, 60];
    let step = 1;
    for (const t of targets) {
      if (t * state.pxPerSec >= 56) { step = t; break; }
      step = t;
    }
    for (let t = 0; t <= total + step; t += step) {
      const x = t * state.pxPerSec;
      if (x > width) break;
      const tick = document.createElement('div');
      tick.className = 've-ruler-tick';
      tick.style.left = x + 'px';
      tick.textContent = t + 's';
      ruler.appendChild(tick);
    }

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
    /* 内容宽度变了，滚动条要跟着更新 */
    requestAnimationFrame(updateScrollbar);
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
  }

  /* ============================================================
   *  时间轴交互：点击定位 / 拖动播放头 / 拖动片段 / 裁剪
   * ============================================================ */
  function initTimelineInteractions() {
    const scroll = $('veTlScroll');
    const ruler = $('veRuler');
    const track = $('veTrack');

    // 某点在时间轴上的秒数
    function xToTime(clientX) {
      const rect = scroll.getBoundingClientRect();
      const x = clientX - rect.left + scroll.scrollLeft;
      return Math.max(0, x / state.pxPerSec);
    }

    // ---- 点击刻度尺 / 轨道空白：移动播放头 ----
    ruler.addEventListener('mousedown', (e) => {
      e.preventDefault();
      seekTo(xToTime(e.clientX));
      const move = (ev) => seekTo(xToTime(ev.clientX));
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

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
        v.src = src.url;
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
    const tol = state.playing ? 0.35 : 0.08;
    if (drift > tol) {
      try { v.currentTime = state.playhead; } catch (e) { }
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
      v.src = src.url;
      v.muted = state.previewMuted;
      v.volume = state.previewVolume;
      v.playsInline = true;
      v.preload = 'auto';
      v.dataset.srcId = src.id;
      wrap.appendChild(v);
      refreshZoomOverlay();   // 有了内容就显示缩放浮层
      state.currentVideo = v;
      state.currentSrcId = src.id;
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

    if (state.pendingSeek !== null && state.pendingSeek !== undefined) {
      // 元数据还没就绪，等 loadedmetadata 回调处理，这里不做事
      return;
    }

    const cur = v.currentTime || 0;
    const drift = Math.abs(cur - srcTime);
    const tol = state.playing ? 0.35 : 0.08;

    if (drift > tol) {
      try { v.currentTime = srcTime; } catch (e) { }
      state.lastSeek = srcTime;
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

    if (state.playhead >= _total - 1e-6) {
      stopPlay();
      return;
    }
    state.rafId = requestAnimationFrame(tick);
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
  function renderProps() {
    const box = $('veProps');
    const c = selectedClip();
    if (!c) {
      box.innerHTML = '<div class="ve-nosel">在时间轴上选择一个片段<br>即可调整它的参数</div>';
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
    applyBtn.disabled = !!state.applying;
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
        $('veSeqInfo').textContent = state.seq.length + ' 个片段 · ' + seqDuration().toFixed(1) + 's';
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

  function setBusy(b) {
    state.busy = b;
    $('veRunBtn').disabled = b;
    /* 序列非空就能导出/保存 —— 没结果时点下去会自动渲染 */
    const _canExport = !b && state.seq.length > 0;
    $('veSaveToLibBtn').disabled = !_canExport;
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
      fps: 24,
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
    if (!ops.width && firstSrc && firstSrc.width) ops.width = firstSrc.width;
    if (!ops.height && firstSrc && firstSrc.height) ops.height = firstSrc.height;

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
    return data;
  }

  async function runApply() {
    if (state.applying || state.busy) return;
    if (state.seq.length === 0) { toast('序列为空', 'error'); return; }

    state.applying = true;
    renderProps();
    startFakeProgress();
    setStatus('正在应用…');

    try {
      const data = await renderSequence((msg) => setStatus(msg));
      stopFakeProgress();

      state.appliedUrl = PROXY_BASE + data.url;
      state.lastUrl = state.appliedUrl;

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
  async function captureCurrentFrame() {
      if (state.busy) return;
  
      if (!state.currentVideo) { toast('当前没有可截图的画面', 'error'); return; }
      if (state.seq.length === 0) { toast('序列为空', 'error'); return; }
  
      /* 播放头所在的片段 */
      const hit = clipAtTime(state.playhead);
      if (!hit) { toast('播放头停在空隙上，没有画面', 'error'); return; }
  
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
        setStatus('已截取 ' + srcTime.toFixed(2) + 's 处画面，发送至图库', 'ok');
      } catch (e) {
        console.error('[截图] 失败:', e);
        setStatus('截图失败：' + e.message, 'error');
        toast('❌ 截图失败: ' + e.message, 'error');
      } finally {
        setBusy(false);
        stopFakeProgress();
      }
    }

  /* 保存至图库：没应用过就先自动应用 */
  async function saveToLibrary() {
    if (state.busy) return;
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

    $('veExpW').value = exportCfg.w || nat.w;
    $('veExpH').value = exportCfg.h || nat.h;
    $('veExpLockRatio').checked = exportCfg.lockRatio;
    $('veExpCrf').value = exportCfg.crf;
    $('veExpCrfVal').value = exportCfg.crf;
    $('veExpAudioBitrate').value = String(exportCfg.audioBitrate);
    $('veExpFormat').value = exportCfg.format;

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
    $('veExpFormat').addEventListener('change', (e) => {
      exportCfg.format = e.target.value;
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
    if (state.busy) return;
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
  async function downloadToTarget(data) {
    const ext = exportCfg.format === 'mkv' ? 'mkv' : 'mp4';
    const fname = 'bluebox_' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.' + ext;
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
      state.pxPerSec = parseFloat(e.target.value);
      updateZoomLabel();
      renderTimeline();
      followPlayhead();   // 缩放后把播放头拉回可视区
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
    updateZoomLabel();
    renderBin();
    initTimelineInteractions();
    initCustomScrollbar();
    initPreviewZoom();
    initExportModal();
    renderAll();

    if (!ok) {
      $('vePreview').innerHTML =
        '<div class="ve-preview-empty">没有收到视频<br>' +
        '<span style="font-size:12.5px;">请回到主页选中视频后重新打开编辑器</span></div>';
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
