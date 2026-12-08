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

    /* 窗口尺寸与遮罩编辑器保持一致（1536×1024），避免两个编辑器打开后大小不一。 */
    const w = 1536;
    const h = 1024;
    const win = window.open(
        'video-editor.html',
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
    appendSystemMsg('🎬 视频编辑器已打开（' + list.length + ' 个视频）');

    /* 开始轮询编辑器回传的结果（用于「保存至图库」） */
    if (typeof _startVideoEditorPolling === 'function') {
        _startVideoEditorPolling();
    }
}

window.openVideoEditorForSelection = openVideoEditorForSelection;
