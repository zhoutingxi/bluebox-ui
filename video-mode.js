/* ============================================================
 * BlueBox UI — 视频支持工具库
 * ------------------------------------------------------------
 * 这个文件只做「视频能力」，不碰任何业务布局：
 *
 *   1) 类型识别     —— 按文件名扩展名判断图片 / 视频
 *   2) 预览元素     —— 生成 <video>（预览窗用，无控件）
 *   3) 弹窗元素     —— 生成 <video controls>（大图弹窗用，有控件）
 *   4) 首帧封面     —— 从视频抓一帧生成缩略图（快照区、图库用）
 *   5) 尺寸读取     —— 读视频的 width / height，供信息栏显示
 *
 * 为什么要独立成文件：
 *   index.html 已经很大，视频相关逻辑集中在这里便于维护，
 *   主流程只需要几行钩子即可。
 *
 * ComfyUI 的 SaveVideo 输出与图片同构：
 *   output[nodeId].images = [{ filename: 'xxx.mp4', subfolder, type }]
 * 所以只要按扩展名分流，其余流程完全一致。
 * ============================================================ */
(function (global) {
    'use strict';

    /* ★ 识别的视频扩展名
       ComfyUI 的 SaveVideo 支持 mp4 / mkv / webm，
       另外兼容 mov / avi 等常见容器，避免用户自己搭工作流时漏判。

       用两个正则是因为两种场景的「结尾」不同：
         · 纯文件名（abc.mp4）        → 扩展名在字符串末尾
         · URL（/view?filename=abc.mp4&type=output）
           → 扩展名后面还有 & 参数，不能锚定 $ */
    const _EXT_LIST = 'mp4|mkv|webm|mov|m4v|avi|flv|wmv';
    const VIDEO_EXT_END = new RegExp('\\.(' + _EXT_LIST + ')$', 'i');
    /* 扩展名后面允许紧跟 & # ? 或字符串结束（? 兼容 xxx.mp4?a=b 这种写法） */
    const VIDEO_EXT_ANY = new RegExp('\\.(' + _EXT_LIST + ')(?:[&#?]|$)', 'i');

    /** 按文件名判断是否为视频 */
    function isVideoName(filename) {
        if (!filename) return false;
        // 去掉查询参数，只留路径部分（纯文件名场景）
        const clean = String(filename).split('?')[0].split('#')[0];
        return VIDEO_EXT_END.test(clean);
    }

    /** 按 URL 判断是否为视频（data: / blob: 无法判断时返回 false） */
    function isVideoUrl(url) {
        if (!url) return false;
        const s = String(url);
        if (/^data:video\//i.test(s)) return true;
        if (/^data:image\//i.test(s)) return false;
        if (/^blob:/i.test(s)) return false;   // blob 地址看不出类型，交给调用方用 mediaKind 判断

        /* ★ ComfyUI 的地址形如 /view?filename=xxx.mp4&type=output，
           扩展名在【查询串中间】，后面还跟着 &type=... 之类的参数。
           所以不能用「以扩展名结尾」的锚定正则，
           这里改用「扩展名后面紧跟 & # 或字符串结束」。 */
        return VIDEO_EXT_ANY.test(s);
    }

    /**
     * 判断一个「媒体对象」是不是视频。
     * 同时看显式标记与文件名 / URL，任一处命中即认为视频。
     * @param {object} item 形如 { name, filename, original, preview, mediaKind }
     */
    function isVideoItem(item) {
        if (!item) return false;
        if (item.mediaKind === 'video') return true;
        if (item.mediaKind === 'image') return false;
        return isVideoName(item.filename) || isVideoName(item.name) ||
            isVideoUrl(item.original) || isVideoUrl(item.url);
    }

    /**
     * ★ 预览用 <video>
     * ------------------------------------------------------------
     * 不带 controls（与 ComfyUI 的 SaveVideo 节点预览一致）：
     *   · 自动播放 + 循环，直观预览
     *   · muted 是浏览器允许自动播放的前提
     *   · playsinline 防止移动端强制全屏
     * 需要声音与控制时请看 createPlayer()。
     */
    function createPreviewVideo(src, opts) {
        const o = opts || {};
        const v = document.createElement('video');
        v.src = src;
        v.muted = true;
        v.defaultMuted = true;
        v.loop = true;
        v.autoplay = true;
        v.playsInline = true;
        v.setAttribute('playsinline', '');
        v.setAttribute('webkit-playsinline', '');
        v.preload = 'metadata';
        v.draggable = false;
        v.className = o.className || '';
        if (o.style) v.style.cssText = o.style;

        /* 自动播放可能被浏览器策略拦截，静默失败即可 ——
           用户仍能看到第一帧（preload: metadata + poster 兜底）。 */
        const tryPlay = () => {
            const p = v.play();
            if (p && typeof p.catch === 'function') p.catch(function () { });
        };
        v.addEventListener('loadeddata', tryPlay, { once: true });
        return v;
    }

    /**
     * ★ 播放用 <video>（大图弹窗）
     * 带完整原生控件，可调音量、拖进度、全屏。
     */
    function createPlayer(src, opts) {
        const o = opts || {};
        const v = document.createElement('video');
        v.src = src;
        v.controls = true;
        v.loop = o.loop !== false;
        v.autoplay = o.autoplay !== false;
        v.playsInline = true;
        v.setAttribute('playsinline', '');
        v.preload = o.preload || 'auto';
        v.className = o.className || '';
        if (o.style) v.style.cssText = o.style;

        /* 弹窗里默认不静音（用户是来认真看的），
           但浏览器会阻止「有声自动播放」，所以先静音播放，
           再取消静音；失败则保持静音，用户手动开声音。 */
        if (o.unmuteOnOpen !== false) {
            v.muted = true;
            v.addEventListener('canplay', function () {
                const p = v.play();
                if (p && typeof p.catch === 'function') {
                    p.then(function () { v.muted = false; }).catch(function () { });
                } else {
                    v.muted = false;
                }
            }, { once: true });
        } else {
            v.muted = false;
        }
        return v;
    }

    /**
     * ★ 从视频抓首帧，返回 dataURL
     * ------------------------------------------------------------
     * 用途：快照缩略图、图库缩略图。
     *
     * 注意跨域：视频来自 ComfyUI 的 /view，与页面同源（都走 127.0.0.1），
     * 因此 canvas 可以正常读取像素。若以后换成跨域地址，
     * 需要给 video 加 crossOrigin='anonymous' 且服务端允许。
     *
     * @param {string} src    视频地址
     * @param {object} opt    { maxWidth, quality, timeout }
     * @returns {Promise<string|null>} dataURL，失败返回 null
     */
    function captureFirstFrame(src, opt) {
        const o = opt || {};
        const maxW = o.maxWidth || 480;
        const quality = o.quality != null ? o.quality : 0.82;
        const timeout = o.timeout || 12000;

        return new Promise(function (resolve) {
            let done = false;
            const finish = (val) => {
                if (done) return;
                done = true;
                try { v.pause(); } catch (e) { }
                v.removeAttribute('src');
                try { v.load(); } catch (e) { }   // 释放解码资源
                resolve(val);
            };

            const v = document.createElement('video');
            v.muted = true;
            v.playsInline = true;
            v.setAttribute('playsinline', '');
            v.preload = 'auto';
            /* 首帧通常是 0 秒；个别编码第一帧是黑的，
               所以优先取 0，若抓到全黑再尝试 0.1 秒。 */
            v.crossOrigin = 'anonymous';

            const timer = setTimeout(function () {
                console.warn('[video] 首帧抓取超时:', src);
                finish(null);
            }, timeout);

            v.addEventListener('error', function () {
                clearTimeout(timer);
                console.warn('[video] 首帧抓取失败（加载错误）:', src);
                finish(null);
            });

            v.addEventListener('loadeddata', function () {
                /* 先把时间点挪到 0，确保拿到的是首帧 */
                try { v.currentTime = 0; } catch (e) { }
                draw();
            }, { once: true });

            function draw() {
                try {
                    const vw = v.videoWidth || 0;
                    const vh = v.videoHeight || 0;
                    if (!vw || !vh) {
                        clearTimeout(timer);
                        finish(null);
                        return;
                    }
                    const scale = Math.min(1, maxW / vw);
                    const cw = Math.max(1, Math.round(vw * scale));
                    const ch = Math.max(1, Math.round(vh * scale));

                    const c = document.createElement('canvas');
                    c.width = cw;
                    c.height = ch;
                    const ctx = c.getContext('2d');
                    ctx.drawImage(v, 0, 0, cw, ch);

                    const url = c.toDataURL('image/jpeg', quality);
                    clearTimeout(timer);
                    finish(url);
                } catch (e) {
                    /* 跨域污染 canvas 时 toDataURL 会抛错 */
                    clearTimeout(timer);
                    console.warn('[video] 首帧转 dataURL 失败:', e && e.message);
                    finish(null);
                }
            }

            v.src = src;
        });
    }

    /**
     * ★ 读取视频尺寸（宽高）
     * 只加载元数据，不下载整个文件。
     * @returns {Promise<{w:number,h:number,duration:number}|null>}
     */
    function loadVideoMeta(src, timeoutMs) {
        const timeout = timeoutMs || 10000;
        return new Promise(function (resolve) {
            let done = false;
            const finish = (val) => {
                if (done) return;
                done = true;
                try { v.removeAttribute('src'); v.load(); } catch (e) { }
                resolve(val);
            };
            const v = document.createElement('video');
            v.preload = 'metadata';
            v.muted = true;

            const timer = setTimeout(function () { finish(null); }, timeout);
            v.addEventListener('error', function () {
                clearTimeout(timer); finish(null);
            }, { once: true });
            v.addEventListener('loadedmetadata', function () {
                clearTimeout(timer);
                finish({
                    w: v.videoWidth || 0,
                    h: v.videoHeight || 0,
                    duration: isFinite(v.duration) ? v.duration : 0
                });
            }, { once: true });
            v.src = src;
        });
    }

    /** 把秒数格式化成 m:ss */
    function formatDuration(sec) {
        if (!sec || !isFinite(sec)) return '';
        const s = Math.round(sec);
        const m = Math.floor(s / 60);
        const r = s % 60;
        return m + ':' + String(r).padStart(2, '0');
    }

    /* 对外暴露 */
    global.VideoMode = {
        isVideoName,
        isVideoUrl,
        isVideoItem,
        createPreviewVideo,
        createPlayer,
        captureFirstFrame,
        loadVideoMeta,
        formatDuration
    };
})(window);
