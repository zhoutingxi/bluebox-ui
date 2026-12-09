/**
 * ★ 视频入口桥接：把选中的视频交给 video-editor.html
 * ------------------------------------------------------------
 * 为什么用 sessionStorage 传参：
 *   · 视频 URL 可能很长，不适合塞进 query string
 *   · 传的是「地址列表 + 名称」，不是视频本体，体积很小
 *   · 新窗口可以直接读取，无需后端介入
 *
 * 图像编辑器走 IndexedDB 是因为要传图片本体（几 MB 的 base64），
 * 视频这里只传 URL，用 sessionStorage 更轻。
 */
const VIDEO_EDITOR_HANDOFF_KEY = 'bluebox_video_editor_input';

/* 记住上一次打开的编辑器窗口引用。
   用途：再次打开时先关掉它，避免浏览器复用旧窗口 ——
   复用会保留旧页面（不重新加载），导致显示上一批素材。 */
let _videoEditorWin = null;

/* ★ 页面刷新后清掉上次遗留的素材数据
   ------------------------------------------------------------
   sessionStorage 在同一标签页的整个会话期间一直保留，
   刷新页面【不会】清空它。所以会出现：
     刷新主页 → 打开编辑器 → 编辑器读到的是刷新前那批素材。
   （编辑器是独立窗口，它自己能读到的主页 sessionStorage，
     只有主页写入过的那份，而这份可能已经过期。）

   这里在模块加载（即页面刷新完成）时删掉这个键，
   保证「主页没重新选视频就打开编辑器」时编辑器拿不到陈旧数据，
   从而显示「没有收到视频」而不是错误地展示旧素材。

   真正要打开编辑器时，openVideoEditorForSelection 会重新写入最新 payload，
   所以正常流程不受影响。 */
try {
    sessionStorage.removeItem(VIDEO_EDITOR_HANDOFF_KEY);
} catch (e) { }

/**
 * 打开视频编辑器。
 * @param {Array} items 选中的图库/快照条目（可以混有图像，图像会被忽略）
 */
function openVideoEditorForSelection(items) {
    const all = (items && items.length ? items : getMultiSelectedItems()) || [];
    if (all.length === 0) {
        appendSystemMsg('⚠️ 没有选中视频');
        return;
    }

    /* ★ 混选不再拒绝：视频编辑器只对视频起作用，
       把图像静默排除即可。这样图库里图和视频交替出现时，
       直接框选一段就能进编辑器，不用先拆出纯视频段。 */
    const list = all.filter(function (it) {
        return !!(it && window.VideoMode && window.VideoMode.isVideoItem(it));
    });
    const skipped = all.length - list.length;

    if (list.length === 0) {
        appendSystemMsg('⚠️ 选中的都是图像，视频编辑器只处理视频');
        return;
    }
    if (skipped > 0) {
        appendSystemMsg('ℹ️ 已忽略 ' + skipped + ' 个图像，视频编辑器只处理视频');
    }

    const payload = {
        items: list.map(function (it) {
            return {
                url: it.original,
                /* ★ 上传的视频用 blob: URL，新窗口读不到；
                   这里带上 IndexedDB 键，编辑器据此取回文件本体。 */
                videoId: it._videoId || null,
                name: it.filename || it.name || '视频',
                width: it.width || 0,
                height: it.height || 0,
                duration: it.duration || 0,
            };
        }),
        createdAt: Date.now(),
    };

    try {
        sessionStorage.setItem(VIDEO_EDITOR_HANDOFF_KEY, JSON.stringify(payload));
    } catch (e) {
        appendSystemMsg('❌ 传递数据失败: ' + e.message);
        return;
    }

    /* ★ 先关掉已有的编辑器窗口，再开新的
       ------------------------------------------------------------
       原问题：窗口名固定为 'videoEditor'，当编辑器已经开着时，
       window.open 只会把旧窗口提到前面，页面不会重新加载 ——
       而编辑器只在页面加载时读一次 sessionStorage，
       所以永远显示上一批素材。

       试过「打开后 reload」，但时序不可控：setTimeout 到点时
       窗口可能还没 load 完，reload 会被忽略或触发两次。

       现在改成最直接可靠的做法：先关旧窗口，再开新窗口。
       代价是编辑器里未保存的编辑会丢失 —— 但这一点反倒是符合预期的：
       从主页点「打开编辑器」本来就是「用这批新素材重新开始」。
       如果用户需要保留编辑，可以在编辑器里先「应用」或导出。 */
    /* 关闭之前开着的编辑器窗口（如果还开着）。
       用一个模块级引用记住它，比用窗口名去「查找」更可靠 ——
       window.open('', name) 在窗口不存在时会新建空白窗口，副作用更大。 */
    try {
        if (_videoEditorWin && !_videoEditorWin.closed) {
            _videoEditorWin.close();
        }
    } catch (e) { }
    _videoEditorWin = null;

    /* 窗口尺寸与遮罩编辑器保持一致（1536×1024），避免两个编辑器打开后大小不一。 */
    const w = 1536;
    const h = 1024;
    const win = window.open(
        'video-editor.html?v=' + Date.now(),   // 加时间戳，强制不读浏览器缓存
        'videoEditor',
        'width=' + w + ',height=' + h +
        ',left=' + Math.max(0, (screen.width - w) / 2) +
        ',top=' + Math.max(0, (screen.height - h) / 2) +
        ',menubar=no,toolbar=no,location=no,status=no'
    );
    if (!win) {
        appendSystemMsg('⚠️ 弹窗被拦截，请允许弹出窗口后重试');
        return;
    }
    _videoEditorWin = win;
    appendSystemMsg('🎬 视频编辑器已打开（' + list.length + ' 个视频）');

    /* ★ 确认打开的确实是「新页面 + 新素材」
       ------------------------------------------------------------
       即使先关旧窗口再开，仍有一种情况会拿到旧页面：
       主页刚刷新过、而编辑器窗口一直开着 —— 此时 _videoEditorWin
       在刷新后变成 null，关不掉那个旧窗口，window.open 就复用了它。

       这里在打开后稍等一下，检查编辑器页面上的 _VE_READY 标记：
         · 标记等于本次的 createdAt → 正常，说明读到的是这批素材
         · 标记不同 / 不存在     → 是旧页面，强制 reload 一次
       跨窗口读取同源页面的变量是允许的（都是 127.0.0.1 同源）。 */
    const expected = payload.createdAt;
    setTimeout(function () {
        try {
            if (!_videoEditorWin || _videoEditorWin.closed) return;
            let ready = null;
            try { ready = _videoEditorWin._VE_READY; } catch (e) { ready = null; }
            if (ready === expected) return;          // 已是这批素材，无需处理
            console.warn('[编辑器] 检测到非最新页面，强制刷新', { ready: ready, expected: expected });
            try { _videoEditorWin.location.reload(); } catch (e) { }
        } catch (e) { }
    }, 700);

    /* 开始轮询编辑器回传的结果（用于「保存至图库」） */
    if (typeof _startVideoEditorPolling === 'function') {
        _startVideoEditorPolling();
    }
}

window.openVideoEditorForSelection = openVideoEditorForSelection;
