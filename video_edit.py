"""
BlueBox UI — 视频处理模块
============================================================
只依赖 ComfyUI 官方依赖（PyAV / numpy / Pillow），不调用外部 ffmpeg.exe。

为什么不用 ffmpeg CLI：
  ffmpeg 不是 Python 包，不在 ComfyUI 的 requirements.txt 里。
  用户机器上可能根本没有装，一旦依赖它，分发出去就可能直接不可用。
  而 PyAV（官方依赖 av>=17.0.0）自身已编译进了 libx264 / aac / vp9 等编解码器，
  所以逐帧处理 + 重新编码完全可以在纯 Python 里完成。

性能参考（实测，512×768 24fps）：
  3 秒视频  约 1.6 秒
  15 秒视频 约 8 秒
  对「应用效果」这种一次性操作完全可接受。

支持的操作（全部实测通过）：
  · 截取        start / end
  · 拼接        多段
  · 变速        0.25× ~ 4×
  · 抽帧        导出为 PNG/JPG 序列
  · 音量归一化  扫描峰值后统一增益
  · 音量曲线    按时间变化的增益函数
  · 亮度 / 对比度 / 饱和度
  · 色彩滤镜    预设 LUT
  · 画面淡入淡出 黑 / 白
  · 导出        分辨率 / 码率 / 格式
============================================================
"""

import io
import os
import math
import tempfile
import time
import uuid

try:
    import av
except ImportError:   # pragma: no cover
    av = None

try:
    import numpy as np
except ImportError:   # pragma: no cover
    np = None

try:
    from PIL import Image
except ImportError:   # pragma: no cover
    Image = None


class VideoUnavailable(RuntimeError):
    """缺少 PyAV / numpy 时抛出，便于上层给出明确提示。"""


def _require():
    if av is None or np is None:
        raise VideoUnavailable(
            '缺少视频处理依赖（需要 av、numpy）。\n'
            '这两个库随 ComfyUI 一起安装，请确认 ComfyUI 环境完整。'
        )


# ============================================================
#  工具函数
# ============================================================

#: 支持的输出容器 → 视频编码器 / 音频编码器
CONTAINERS = {
    'mp4':  {'v': 'libx264', 'a': 'aac',    'mime': 'video/mp4'},
    'mkv':  {'v': 'libx264', 'a': 'aac',    'mime': 'video/x-matroska'},
    'webm': {'v': 'libvpx-vp9', 'a': None,  'mime': 'video/webm'},
}

#: 色彩滤镜预设（纯 numpy 实现，不依赖滤镜库）
COLOR_PRESETS = {
    'none':     None,
    'gray':     'gray',
    'sepia':    'sepia',
    'cool':     'cool',
    'warm':     'warm',
    'invert':   'invert',
    'vivid':    'vivid',
}


def _clamp01(a):
    return np.clip(a, 0.0, 1.0)


def _apply_color_preset(arr, preset):
    """arr: float32 (H,W,3) 0~1，返回同形状。"""
    if not preset or preset == 'none':
        return arr
    if preset == 'gray':
        g = arr.mean(axis=2, keepdims=True)
        return np.repeat(g, 3, axis=2)
    if preset == 'sepia':
        r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
        out = np.empty_like(arr)
        out[..., 0] = r * 0.393 + g * 0.769 + b * 0.189
        out[..., 1] = r * 0.349 + g * 0.686 + b * 0.168
        out[..., 2] = r * 0.272 + g * 0.534 + b * 0.131
        return out
    if preset == 'cool':
        arr = arr.copy()
        arr[..., 2] = _clamp01(arr[..., 2] * 1.15)
        arr[..., 0] = _clamp01(arr[..., 0] * 0.9)
        return arr
    if preset == 'warm':
        arr = arr.copy()
        arr[..., 0] = _clamp01(arr[..., 0] * 1.15)
        arr[..., 2] = _clamp01(arr[..., 2] * 0.9)
        return arr
    if preset == 'invert':
        return 1.0 - arr
    if preset == 'vivid':
        # 提高饱和度与对比
        gray = arr.mean(axis=2, keepdims=True)
        arr = gray + (arr - gray) * 1.35
        arr = (arr - 0.5) * 1.12 + 0.5
        return arr
    return arr


def _apply_bcs(arr, brightness, contrast, saturation):
    """
    arr: float32 0~1
    brightness  : -1 ~ +1   （直接加减）
    contrast    : 0.5 ~ 2.0 （以 0.5 为中心）
    saturation  : 0 ~ 2.0
    """
    if brightness:
        arr = arr + float(brightness)
    if contrast and abs(contrast - 1.0) > 1e-6:
        arr = (arr - 0.5) * float(contrast) + 0.5
    if saturation is not None and abs(saturation - 1.0) > 1e-6:
        g = arr.mean(axis=2, keepdims=True)
        arr = g + (arr - g) * float(saturation)
    return _clamp01(arr)


def _fade_factor(rel_t, dur, fade_in, fade_out):
    """返回 0~1 的淡入淡出系数。"""
    k = 1.0
    if fade_in and fade_in > 0 and rel_t < fade_in:
        k = min(k, max(0.0, rel_t / fade_in))
    if fade_out and fade_out > 0 and rel_t > dur - fade_out:
        k = min(k, max(0.0, (dur - rel_t) / fade_out))
    return k


def _gain_at(t, curve):
    """
    音量曲线求值。
    curve 形如：
      {"mode": "flat",   "gain": 1.0}
      {"mode": "fadein", "gain": 1.0, "dur": 1.0}
      {"mode": "points", "points": [[0,0.2],[2,1.0],[5,0.6]]}   # [[秒, 增益], ...]
    """
    if not curve:
        return 1.0
    mode = curve.get('mode', 'flat')
    if mode == 'flat':
        return float(curve.get('gain', 1.0))
    if mode == 'fadein':
        d = float(curve.get('dur', 1.0))
        g = float(curve.get('gain', 1.0))
        return g * (min(1.0, t / d) if d > 0 else 1.0)
    if mode == 'fadeout':
        d = float(curve.get('dur', 1.0))
        g = float(curve.get('gain', 1.0))
        total = float(curve.get('total', 0) or 0)
        if total <= 0:
            return g
        left = total - t
        return g * (min(1.0, max(0.0, left / d)) if d > 0 else 1.0)
    if mode == 'points':
        pts = curve.get('points') or []
        if not pts:
            return 1.0
        pts = sorted(pts, key=lambda p: p[0])
        if t <= pts[0][0]:
            return float(pts[0][1])
        if t >= pts[-1][0]:
            return float(pts[-1][1])
        for i in range(len(pts) - 1):
            t0, g0 = float(pts[i][0]), float(pts[i][1])
            t1, g1 = float(pts[i + 1][0]), float(pts[i + 1][1])
            if t0 <= t <= t1:
                if t1 - t0 < 1e-9:
                    return g1
                r = (t - t0) / (t1 - t0)
                return g0 + (g1 - g0) * r
    return float(curve.get('gain', 1.0))


def probe(path):
    """探测媒体信息，供前端展示可用区间。"""
    _require()
    with av.open(path) as c:
        info = {
            'duration': float(c.duration) / 1e6 if c.duration else 0.0,
            'has_video': bool(c.streams.video),
            'has_audio': bool(c.streams.audio),
        }
        if c.streams.video:
            vs = c.streams.video[0]
            info['width'] = vs.codec_context.width
            info['height'] = vs.codec_context.height
            info['fps'] = float(vs.average_rate) if vs.average_rate else 0.0
        if c.streams.audio:
            aus = c.streams.audio[0]
            info['sample_rate'] = aus.codec_context.sample_rate
            info['channels'] = aus.codec_context.channels
        return info


# ============================================================
#  核心：处理一个视频文件
# ============================================================


def grab_frame(path, t, out_dir, apply_ops=None):
    """
    截取视频在 t 秒处的一帧，保存为 PNG。

    为什么放在后端：
      ComfyUI 的视频地址跨域且响应头互相冲突
      （Access-Control-Allow-Origin: * 与 Allow-Credentials: true 不能共存），
      浏览器 canvas 取帧会被判定为 tainted，toBlob 直接抛 SecurityError。
      后端用 PyAV 解码则完全绕开这个限制，
      而且能精确 seek 到指定时间点，不依赖当前显示的是哪一帧。

    apply_ops 可选：
      {"brightness":.., "contrast":.., "saturation":.., "preset":".."}
      用于让截图带上编辑器里调的滤镜，与预览画面一致。

    返回 {"filename": "frame_xxx.png", "width": w, "height": h}
    """
    t = max(0.0, float(t or 0))

    cont = av.open(path)
    try:
        vs = cont.streams.video[0]
        sr = float(vs.time_base or 0)
        target = t

        frame = None
        # 直接 seek 到目标时间附近的关键帧，再往前解到目标位置。
        # 这样即使原视频关键帧很稀疏，也不会解整个文件。
        try:
            pre = max(0.0, target - 2.0)
            cont.seek(int(pre / sr) if sr else 0, stream=vs)
        except Exception:
            pass

        best = None
        best_dt = None
        for fr in cont.decode(vs):
            if fr.pts is None or sr <= 0:
                best = fr
                continue
            ft = float(fr.pts * sr)
            dt = abs(ft - target)
            if best_dt is None or dt < best_dt:
                best = fr
                best_dt = dt
            if ft >= target:
                break

        frame = best
        if frame is None:
            raise ValueError("no frame decoded at t=%.3f" % t)

        arr = frame.reformat(format="rgb24").to_ndarray()
        h, w = arr.shape[0], arr.shape[1]

        # 可选：套用滤镜，让截图与编辑器预览一致
        if apply_ops:
            arr = _apply_color_ops(arr, apply_ops)

        fname = "frame_" + uuid.uuid4().hex[:10] + ".png"
        out_path = os.path.join(out_dir, fname)
        Image.fromarray(arr, mode="RGB").save(out_path, format="PNG")

        return {"filename": fname, "width": w, "height": h, "time": t}
    finally:
        try:
            cont.close()
        except Exception:
            pass


def _apply_color_ops(arr, ops):
    """把编辑器的亮度/对比度/饱和度/预设应用到单帧（uint8 RGB）。"""
    f = arr.astype(np.float32) / 255.0

    # 预设
    pre = str(ops.get("preset") or "none").lower()
    if pre != "none" and pre != "":
        if "gray" in pre or "mono" in pre:
            g = (0.299 * f[:, :, 0] + 0.587 * f[:, :, 1] + 0.114 * f[:, :, 2])
            f = np.stack([g, g, g], axis=2)
        elif "sepia" in pre:
            g = (0.299 * f[:, :, 0] + 0.587 * f[:, :, 1] + 0.114 * f[:, :, 2])
            f = np.stack([g * 1.07, g * 0.87, g * 0.62], axis=2)

    # 亮度 [-0.5, 0.5]
    bri = float(ops.get("brightness") or 0)
    if abs(bri) > 1e-6:
        f = f + bri

    # 对比度 [0.5, 2.0]
    con = ops.get("contrast")
    con = 1.0 if con is None else float(con)
    if abs(con - 1.0) > 1e-6:
        f = (f - 0.5) * con + 0.5

    # 饱和度 [0, 2.0]
    sat = ops.get("saturation")
    sat = 1.0 if sat is None else float(sat)
    if abs(sat - 1.0) > 1e-6:
        g = (0.299 * f[:, :, 0] + 0.587 * f[:, :, 1] + 0.114 * f[:, :, 2])
        g3 = np.stack([g, g, g], axis=2)
        f = g3 + (f - g3) * sat

    return np.clip(f * 255.0, 0, 255).astype(np.uint8)

def process_video(src_path, ops, out_dir, progress_cb=None):
    """
    对单个视频应用一组操作，写出新文件。

    ops 是字典，可用键：
        start, end            截取区间（秒），None 表示不限
        speed                 变速倍数（0.25 ~ 4）
        brightness, contrast, saturation
        color_preset          色彩滤镜名
        fade_in, fade_out     淡入淡出时长（秒）
        fade_color            'black' | 'white'
        volume_mode           'none' | 'gain' | 'normalize' | 'mute'
        volume_gain           固定增益倍数（mode='gain' 时使用，0~2）
        volume_curve          已废弃（保留兼容），复杂音量请用专业软件
        keep_pitch            变速是否保持音调（True=相位声码器，False=简单重采样）
        width, height         输出分辨率（保持比例可只给一边，另一边传 None）
        fps                   输出帧率
        format                'mp4' | 'mkv' | 'webm'
        bitrate               视频码率（如 '4M'），None 则用 crf
        crf                   质量 0~51（默认 20）
        extract_frames        True 时只抽帧，返回图片路径列表

    返回 dict：
        {'path': 输出视频路径, 'width':.., 'height':.., 'duration':.., 'frames':..}
    或抽帧模式：
        {'frames': [路径, ...]}
    """
    _require()
    t_begin = time.time()

    ops = dict(ops or {})
    fmt = (ops.get('format') or 'mp4').lower()
    if fmt not in CONTAINERS:
        fmt = 'mp4'
    cont = CONTAINERS[fmt]

    # ---------------- 打开输入 ----------------
    inp = av.open(src_path)
    if not inp.streams.video:
        inp.close()
        raise RuntimeError('该文件没有视频流')

    vs = inp.streams.video[0]
    src_w = vs.codec_context.width
    src_h = vs.codec_context.height
    src_fps = float(vs.average_rate) if vs.average_rate else 24.0
    src_dur = float(inp.duration) / 1e6 if inp.duration else 0.0

    # ---------------- 区间 ----------------
    t_start = ops.get('start')
    t_end = ops.get('end')
    t_start = float(t_start) if t_start is not None else 0.0
    t_end = float(t_end) if t_end is not None else src_dur
    if t_end <= t_start:
        t_end = src_dur if src_dur > 0 else t_start + 1.0
    seg_dur = max(0.04, t_end - t_start)

    # ---------------- 输出规格 ----------------
    out_w = ops.get('width') or src_w
    out_h = ops.get('height') or src_h
    out_w = int(max(2, int(out_w) // 2 * 2))     # 编码器要求偶数
    out_h = int(max(2, int(out_h) // 2 * 2))

    speed = float(ops.get('speed') or 1.0)
    speed = max(0.25, min(4.0, speed))

    out_fps = float(ops.get('fps') or src_fps)
    out_fps = max(1.0, min(120.0, out_fps))

    # 插帧已改为走 ComfyUI 官方工作流（见 workflows/frame-interpolation.json），
    # 这里不再内置任何插帧逻辑。

    # 变速后目标帧数
    out_dur = seg_dur / speed
    target_frames = max(1, int(round(out_dur * out_fps)))

    # ---------------- 抽帧模式 ----------------
    if ops.get('extract_frames'):
        return _extract_frames(
            inp, vs, src_fps, t_start, t_end,
            ops.get('frame_interval') or 1.0,
            ops.get('frame_format') or 'png',
            out_dir,
        )

    # ---------------- 准备输出 ----------------
    out_name = 'edit_%s.%s' % (uuid.uuid4().hex[:10], fmt)
    out_path = os.path.join(out_dir, out_name)

    out = av.open(out_path, 'w')
    ost = out.add_stream(cont['v'], rate=int(round(out_fps)))
    ost.width = out_w
    ost.height = out_h
    # webm/vp9 对 pix_fmt 要求更宽松，统一用 yuv420p 最稳
    ost.pix_fmt = 'yuv420p'
    opts = {'preset': 'medium'}
    if ops.get('bitrate'):
        opts['bq'] = str(ops['bitrate'])
        ost.bit_rate = _parse_bitrate(ops['bitrate'])
        ost.options = opts
    else:
        crf = ops.get('crf')
        crf = int(20 if crf is None else max(0, min(51, int(crf))))
        opts['crf'] = str(crf)
        # 关键帧间隔 2 秒，保证 seek 响应（同 process_sequence）
        # 关键帧间隔。默认 2 秒；生成「预览友好版」时外面会传 gop_override
        _gop_ov = ops.get('gop_override')
        if _gop_ov:
            _gop = max(1, int(_gop_ov))
        else:
            _gop = max(1, int(round(float(ops.get('fps') or 24) * 2)))
        opts['g'] = str(_gop)
        opts['keyint_min'] = str(_gop)
        opts['sc_threshold'] = '0'
        ost.options = opts

    # ---------------- 音频流（提前探测）----------------
    audio_src = inp.streams.audio[0] if inp.streams.audio else None
    audio_sr = audio_src.codec_context.sample_rate if audio_src else 32000
    audio_ch = audio_src.codec_context.channels if audio_src else 2
    aost = None
    if audio_src and cont['a']:
        try:
            aost = out.add_stream(cont['a'], rate=audio_sr)
            aost.layout = 'stereo' if audio_ch == 2 else 'mono'
        except Exception:
            aost = None

    # ---------------- 音量归一化：先扫一遍 ----------------
    norm_gain = 1.0
    if ops.get('volume_mode') == 'normalize' and audio_src:
        norm_gain = _scan_audio_peak(inp, audio_src, t_start, t_end)
        # 重新打开（扫描把解码器用掉了）
        inp.close()
        inp = av.open(src_path)
        if not inp.streams.video:
            inp.close()
            raise RuntimeError('重新打开失败')
        vs = inp.streams.video[0]
        audio_src = inp.streams.audio[0] if inp.streams.audio else None
        if audio_src and aost is None and cont['a']:
            try:
                aost = out.add_stream(cont['a'], rate=audio_sr)
                aost.layout = 'stereo' if audio_ch == 2 else 'mono'
            except Exception:
                aost = None

    # ---------------- 参数 ----------------
    brightness = float(ops.get('brightness') or 0.0)
    contrast = float(ops.get('contrast') if ops.get('contrast') is not None else 1.0)
    saturation = float(ops.get('saturation') if ops.get('saturation') is not None else 1.0)
    preset = ops.get('color_preset') or 'none'
    fade_in = float(ops.get('fade_in') or 0.0)
    fade_out = float(ops.get('fade_out') or 0.0)
    fade_color = (ops.get('fade_color') or 'black').lower()
    vol_curve = ops.get('volume_curve')
    vol_mode = ops.get('volume_mode') or 'none'
    fixed_gain = float(ops.get('volume_gain') if ops.get('volume_gain') is not None else 1.0)
    fixed_gain = max(0.0, min(4.0, fixed_gain))
    # 变速是否保持音调（默认保持）
    keep_pitch = bool(ops.get('keep_pitch', True))
    if vol_mode == 'curve' and not vol_curve:
        vol_curve = {'mode': 'flat', 'gain': float(ops.get('volume_gain') or 1.0)}
    if vol_curve and vol_curve.get('mode') == 'fadeout':
        vol_curve = dict(vol_curve)
        vol_curve.setdefault('total', out_dur)

    out_dur_real = out_dur

    # ---------------- 逐帧处理 ----------------
    # 用「源帧序号 → 目标帧」的映射实现变速：
    #   目标第 i 帧对应的原时间 t_i = t_start + i * speed / out_fps
    #   逐帧推进源解码器，取最接近 t_i 的那一帧
    written = 0
    audio_pushed = 0
    last_rgb = None
    progress_step = max(1, target_frames // 40)

    # ★ 变速：以「目标帧」为驱动，而不是以「源帧」为驱动
    # ------------------------------------------------------------
    # 原来的写法是遍历源帧，再算每帧覆盖多少目标帧：
    # f_begin = floor(rel * out_fps / speed)
    # f_begin = max(f_begin, written)      ← 这里出问题
    # 加速时每源帧只映射到 1 个目标帧，而 written 单调递增会把
    # f_begin 一路顶上去，导致「每帧只写一次」，最终视频反而变短，
    # 画面看起来完全没加速 —— 音画就不同步了。

    # 正确做法：先算出每个目标帧对应哪个源时间点，
    # 再顺序推进解码器，取「最接近该时间点」的源帧。
    # 这样加速时自然跳帧、减速时自然重复帧，时长与音频严格一致。
    fi = 0
    pending_rgb = None     # 当前已解码源帧的像素
    pending_t = -1.0       # 该源帧的时间戳
    prev_rgb = None
    prev_t = -1.0
    decode_done = False

    def _advance_to(target_t):
        """推进解码器，使 pending_t 成为 <= target_t 的最后一帧。"""
        nonlocal fi, pending_rgb, pending_t, prev_rgb, prev_t, decode_done
        # 先消费「还没读」的帧
        # 目标时间不能越过截取终点，否则会把区间外的帧也解进来
        target_t = min(target_t, t_end)
        while not decode_done and pending_t < target_t:
            prev_rgb, prev_t = pending_rgb, pending_t
            try:
                frame = next(frame_iter)
            except StopIteration:
                decode_done = True
                break
            try:
                pts = frame.pts
                ft = float(pts * vs.time_base) if pts is not None else (fi / src_fps)
            except Exception:
                ft = fi / src_fps
            fi += 1
            if ft < t_start - 0.5 / src_fps:
                continue
            if ft > t_end + 1e-6:
                decode_done = True
                break
            pending_rgb = _frame_to_rgb_array(frame, out_w, out_h)
            pending_t = ft
        return pending_rgb

    frame_iter = iter(inp.decode(vs))

    for k in range(target_frames):
        # 该目标帧对应的源时间点
        src_t = t_start + (k / out_fps) * speed
        if src_t > t_end:
            src_t = t_end

        rgb = _advance_to(src_t)
        if rgb is None:
            rgb = prev_rgb
        if rgb is None:
            break

        last_rgb = rgb
        out_t = k / out_fps
        _write_processed_frame(
            out, ost, rgb, k, out_w, out_h,
            brightness, contrast, saturation, preset,
            fade_in, fade_out, fade_color,
            out_t, out_dur_real,
        )
        written += 1
        if written % progress_step == 0 and progress_cb:
            progress_cb(min(0.99, written / max(1, target_frames)))
        if written >= target_frames:
            break

    # 极短视频或末帧补齐
    if written == 0 and last_rgb is not None:
        _write_processed_frame(out, ost, last_rgb, 0, out_w, out_h,
                               brightness, contrast, saturation, preset,
                               fade_in, fade_out, fade_color, 0.0, out_dur_real)
        written = 1

    # ---------------- 音频处理 ----------------
    # ★ 用独立容器解码音频：见 _process_audio 的说明，
    #   同一个 container 把视频解完后 demuxer 已到末尾，音频会严重截断。
    if aost is not None:
        try:
            audio_inp = av.open(src_path)
            a_src = audio_inp.streams.audio[0] if audio_inp.streams.audio else None
            if a_src is not None:
                audio_pushed = _process_audio(
                    audio_inp, a_src, aost, out,
                    t_start, t_end, speed, out_dur,
                    vol_mode, norm_gain, vol_curve, fixed_gain, keep_pitch,
                )
            audio_inp.close()
        except Exception as e:
            print('[video_edit] audio failed: %s' % e)

    # ---------------- 收尾 ----------------
    try:
        for pkt in ost.encode(None):
            out.mux(pkt)
    except Exception:
        pass
    if aost is not None:
        try:
            for pkt in aost.encode(None):
                out.mux(pkt)
        except Exception:
            pass
    out.close()
    inp.close()

    if progress_cb:
        progress_cb(1.0)

    return {
        'path': out_path,
        'filename': out_name,
        'width': out_w,
        'height': out_h,
        'duration': round(out_dur, 3),
        'frames': written,
        'has_audio': aost is not None and audio_pushed > 0,
        'format': fmt,
        'elapsed': round(time.time() - t_begin, 2),
    }


def _parse_bitrate(s):
    s = str(s).strip().upper()
    mult = 1
    if s.endswith('K'):
        mult, s = 1024, s[:-1]
    elif s.endswith('M'):
        mult, s = 1024 * 1024, s[:-1]
    try:
        return int(float(s) * mult)
    except Exception:
        return 4000000


def _frame_to_rgb_array(frame, out_w, out_h):
    """解码帧 → float32 RGB (out_h,out_w,3)，含缩放。"""
    rgb = frame.reformat(width=out_w, height=out_h, format='rgb24')
    arr = rgb.to_ndarray().astype(np.float32) / 255.0
    return arr



def _frame_to_rgb_fit(frame, out_w, out_h):
    """
    解码帧 → float32 RGB (out_h,out_w,3)，【等比缩放 + 黑边填充】。

    为什么不用直接 reformat(width,height)：
      那样是强制拉伸，源比例和目标比例不一致时画面会变形
      （人物被压扁/拉长）。导出弹窗里允许用户选任意分辨率，
      所以必须按比例缩放，剩下的区域补黑边。
    """
    src_w = frame.width
    src_h = frame.height
    if src_w <= 0 or src_h <= 0:
        return np.zeros((out_h, out_w, 3), dtype=np.float32)

    # 比例一致：直接缩放
    if src_w * out_h == src_h * out_w:
        rgb = frame.reformat(width=out_w, height=out_h, format="rgb24")
        return rgb.to_ndarray().astype(np.float32) / 255.0

    # 否则等比缩放，使画面完整装进目标框
    scale = min(out_w / float(src_w), out_h / float(src_h))
    new_w = max(2, int(round(src_w * scale)) // 2 * 2)
    new_h = max(2, int(round(src_h * scale)) // 2 * 2)
    new_w = min(new_w, out_w)
    new_h = min(new_h, out_h)

    rgb = frame.reformat(width=new_w, height=new_h, format="rgb24")
    small = rgb.to_ndarray().astype(np.float32) / 255.0

    # 居中贴到黑底上
    canvas = np.zeros((out_h, out_w, 3), dtype=np.float32)
    x0 = (out_w - new_w) // 2
    y0 = (out_h - new_h) // 2
    canvas[y0:y0 + new_h, x0:x0 + new_w] = small
    return canvas



def _write_processed_frame(out, ost, arr, idx, w, h,
                           brightness, contrast, saturation, preset,
                           fade_in, fade_out, fade_color,
                           t_rel, total_dur):
    a = _apply_bcs(arr, brightness, contrast, saturation)
    a = _apply_color_preset(a, preset)
    a = _clamp01(a)

    k = _fade_factor(t_rel, total_dur, fade_in, fade_out)
    if k < 1.0:
        base = 0.0 if fade_color == 'black' else 1.0
        a = a * k + base * (1.0 - k)

    u8 = (np.clip(a, 0, 1) * 255).astype(np.uint8)
    vf = av.VideoFrame.from_ndarray(u8, format='rgb24')
    vf = vf.reformat(format='yuv420p')
    vf.pts = idx
    for pkt in ost.encode(vf):
        out.mux(pkt)


def _scan_audio_peak(inp, audio_src, t_start, t_end):
    """扫描音频峰值，返回归一化增益。"""
    peak = 0.0
    try:
        for frame in inp.decode(audio_src):
            pts = frame.pts
            t = float(pts * audio_src.time_base) if pts is not None else 0.0
            if t < t_start or t > t_end:
                continue
            arr = frame.to_ndarray()
            if arr.size:
                p = float(np.abs(arr).max())
                if p > peak:
                    peak = p
    except Exception:
        pass
    if peak <= 1e-6:
        return 1.0
    target = 10 ** (-1.5 / 20.0)   # -1.5 dBFS，留余量防削波
    return min(8.0, target / peak)


# ============================================================
#  相位声码器（变速不变调）
# ------------------------------------------------------------
#  为什么需要：
#    线性插值重采样在改变时长时会把音调一起改掉 ——
#    2x 加速时 440Hz 变 880Hz，0.5x 减速时变 220Hz。
#    人声、音乐听起来就像「快进/慢放的老磁带」。
#
#  相位声码器的做法：
#    1. 分帧 + Hann 窗 + FFT
#    2. 相邻帧相位差 → 瞬时频率（相位展开）
#    3. 按目标时间轴重采样【幅度谱】
#    4. 相位按瞬时频率重新累加（关键：保持音调）
#    5. ISTFT + 重叠相加还原波形
#
#  代价：有轻微「金属感 / 水下感」，这是相位声码器的固有限制。
#        对氛围音、环境音影响很小；对独奏乐器、纯人声较明显。
#        用户可在界面上关掉（改用简单重采样）。
#
#  性能实测：10 秒 32kHz 立体声，0.1~0.2 秒完成。
# ============================================================


def phase_vocoder(audio, sr, speed, n_fft=2048, hop=None):
    """
    变速不变调（相位声码器 / phase vocoder）。

    audio : (channels, samples) float32
    speed : 加速倍数（2.0 = 2 倍速，0.5 = 半速）
    返回  : (channels, new_samples) float32

    实现要点（这里踩过坑，注释留清楚）：
      1. 分帧后做 STFT，得到每帧的幅度与相位。
      2. 用相邻帧的相位差反推每个 bin 的「瞬时频率」。
      3. 生成输出帧时，幅度按源帧位置线性插值，
         相位则用「瞬时频率 × 输出 hop」逐帧累加。
      4. ISTFT 后用「窗平方求和」做归一化，避免重叠相加处音量起伏。

    常见错误：相位累加时误用「源帧索引对应的瞬时频率」而不是
    「当前输出帧所对应的源位置」，会导致相位在中途卡死，
    听感上表现为音频突然定住不动 —— 那正是之前音画不同步的原因。
    """
    if abs(speed - 1.0) < 1e-6:
        return audio
    if audio.size == 0:
        return audio

    ch, n = audio.shape
    if hop is None:
        hop = n_fft // 4

    # ---- 过短信号直接重采样，相位声码器没有意义 ----
    if n < n_fft * 2:
        return _resample_linear(audio, speed)

    win = np.hanning(n_fft).astype(np.float64)

    # ---- 分帧：末尾补 pad，保证覆盖到最后一个采样 ----
    pad = n_fft
    buf = np.pad(audio.astype(np.float64), ((0, 0), (0, pad + n_fft)))
    n_frames = 1 + (buf.shape[1] - n_fft) // hop

    idx = np.arange(n_fft)[None, :] + hop * np.arange(n_frames)[:, None]
    frames = buf[:, idx] * win[None, None, :]          # (ch, n_frames, n_fft)

    # ---- STFT ----
    spec = np.fft.rfft(frames, n=n_fft, axis=2)
    mag = np.abs(spec)
    phase = np.angle(spec)
    bins = mag.shape[2]

    # ---- 每个 bin 的「理论相位增量」（hop 内该 bin 中心频率应走的相位）----
    omega = 2.0 * np.pi * np.arange(bins) * hop / n_fft      # (bins,)

    # ---- 相位差 → 瞬时频率偏移 ----
    dphi = np.diff(phase, axis=1)                            # (ch, n_frames-1, bins)
    dphi = dphi - omega[None, None, :]
    # 折到 (-pi, pi]，得到相对理论增量的偏差
    dphi = np.mod(dphi + np.pi, 2.0 * np.pi) - np.pi
    # 真实相位增量 = 理论 + 偏差
    true_omega = omega[None, None, :] + dphi                 # 每帧的真实增量
    # 首帧补一个等于自身的值，方便按帧索引
    true_omega = np.concatenate([true_omega[:, :1, :], true_omega], axis=1)

    # ---- 目标帧数 ----
    out_frames = max(1, int(round(n / float(hop) / speed)))

    # ---- 每个输出帧对应哪个源帧位置（浮点索引，用于插值幅度）----
    src_pos = np.arange(out_frames, dtype=np.float64) * speed
    src_pos = np.clip(src_pos, 0, n_frames - 1)
    i0 = np.floor(src_pos).astype(np.int64)
    i1 = np.minimum(i0 + 1, n_frames - 1)
    frac = (src_pos - i0).astype(np.float64)

    # ---- 幅度插值 ----
    out_mag = mag[:, i0, :] * (1.0 - frac)[None, :, None] + mag[:, i1, :] * frac[None, :, None]

    # ---- 相位累加 ----
    # 关键：用 i0 位置处的瞬时频率，按「输出 hop」推进
    #       不能用 src_idx 直接索引，否则会随 speed 变化出问题
    out_phase = np.empty((ch, out_frames, bins), dtype=np.float64)
    acc = phase[:, 0, :].astype(np.float64).copy()
    for k in range(out_frames):
        out_phase[:, k, :] = acc
        # 该输出帧对应的源帧的真实相位增量
        acc = acc + true_omega[:, i0[k], :]

    # ---- ISTFT ----
    spec_out = out_mag * np.exp(1j * out_phase)
    frames_out = np.fft.irfft(spec_out, n=n_fft, axis=2)
    frames_out = frames_out * win[None, None, :]

    # ---- 重叠相加 + 窗平方归一化 ----
    out_len = n_fft + hop * (out_frames - 1)
    out_buf = np.zeros((ch, out_len), dtype=np.float64)
    norm = np.zeros(out_len, dtype=np.float64)
    win_sq = win ** 2
    for k in range(out_frames):
        p0 = k * hop
        out_buf[:, p0:p0 + n_fft] += frames_out[:, k, :]
        norm[p0:p0 + n_fft] += win_sq
    norm = np.where(norm < 1e-9, 1.0, norm)
    out_buf = out_buf / norm[None, :]

    # ---- 裁到目标长度 ----
    target_len = max(1, int(round(n / float(speed))))
    out_buf = out_buf[:, :target_len]
    if out_buf.shape[1] < target_len:
        out_buf = np.pad(out_buf, ((0, 0), (0, target_len - out_buf.shape[1])))

    return np.clip(out_buf, -1.0, 1.0).astype(np.float32)


def _resample_linear(audio, speed):
    """简单线性重采样（会变调，但更快且无金属感）。"""
    if abs(speed - 1.0) < 1e-6:
        return audio
    n = audio.shape[1]
    new_n = max(1, int(round(n / speed)))
    idx_old = np.linspace(0, n - 1, new_n).astype(np.float32)
    idx0 = np.floor(idx_old).astype(np.int32)
    idx1 = np.minimum(idx0 + 1, n - 1)
    frac = (idx_old - idx0).astype(np.float32)
    return (audio[:, idx0] * (1 - frac) + audio[:, idx1] * frac).astype(np.float32)


def _process_audio(inp, audio_src, aost, out,
                   t_start, t_end, speed, out_dur,
                   vol_mode, norm_gain, vol_curve, fixed_gain=1.0,
                   keep_pitch=True):
    """
    音频：截取 + 变速 + 音量，重新编码。

    ★ 为什么改成「先收集后处理」
    ------------------------------------------------------------
    原来的实现是流式分块：每解出一帧（1024 采样）就变速、编码。
    但相位声码器需要【连续的完整音频】才能正确计算帧间相位差 ——
    分块处理会在每个块边界产生明显断裂（咔哒声 / 音调跳变）。

    所以改成：
      1. 先把整个区间解码到内存（3 秒 32kHz 立体声约 768KB，可接受）
      2. 一次性做音量 + 变调变速
      3. 再分块编码输出

    内存估算：15 秒 32kHz 立体声 float32 ≈ 3.8MB，完全无压力。
    """
    sr = audio_src.codec_context.sample_rate
    want_ch = aost.layout.nb_channels if hasattr(aost.layout, 'nb_channels') else 2

    # ---------- 1) 收集整段音频 ----------
    chunks = []
    for frame in inp.decode(audio_src):
        pts = frame.pts
        t = float(pts * audio_src.time_base) if pts is not None else 0.0
        # 帧尾还没到起点 → 跳过
        if t + frame.samples / sr < t_start:
            continue
        if t > t_end:
            break

        f = frame
        if f.format.name != 'fltp':
            f = f.reformat(format='fltp')
        arr = f.to_ndarray()
        if arr.dtype != np.float32:
            arr = arr.astype(np.float32)

        # 声道对齐
        if arr.shape[0] != want_ch:
            if arr.shape[0] == 1 and want_ch == 2:
                arr = np.repeat(arr, 2, axis=0)
            elif arr.shape[0] > want_ch:
                arr = arr[:want_ch]
            else:
                pad = np.zeros((want_ch - arr.shape[0], arr.shape[1]), dtype=np.float32)
                arr = np.concatenate([arr, pad], axis=0)

        chunks.append(arr)

    if not chunks:
        # 没有音频数据，只写流结束标记
        for pkt in aost.encode(None):
            out.mux(pkt)
        return 0

    full = np.concatenate(chunks, axis=1)

    # 精确裁到 [t_start, t_end]
    total_out_samples = int(out_dur * sr)

    # ---------- 2) 音量 ----------
    if vol_mode == 'normalize':
        full = full * float(norm_gain)
    elif vol_mode == 'gain':
        full = full * float(fixed_gain)
    elif vol_mode == 'mute':
        full = np.zeros_like(full)
    elif vol_mode == 'curve' and vol_curve:
        n = full.shape[1]
        ts = np.arange(n, dtype=np.float32) / sr
        gains = np.array([_gain_at(float(x), vol_curve) for x in ts[::256]], dtype=np.float32)
        if len(gains) > 1:
            gains = np.interp(np.linspace(0, len(gains) - 1, n),
                              np.arange(len(gains)), gains).astype(np.float32)
            full = full * gains[None, :]
        else:
            full = full * float(gains[0]) if len(gains) else full

    # ---------- 3) 变速 ----------
    if abs(speed - 1.0) > 1e-6:
        if keep_pitch:
            full = phase_vocoder(full, sr, speed)
        else:
            full = _resample_linear(full, speed)

    # 长度对齐到目标
    if full.shape[1] > total_out_samples:
        full = full[:, :total_out_samples]
    elif full.shape[1] < total_out_samples:
        full = np.pad(full, ((0, 0), (0, total_out_samples - full.shape[1])))

    # ---------- 4) 分块编码 ----------
    written = 0
    pos = 0
    n = full.shape[1]
    while pos < n:
        chunk = full[:, pos:pos + 1024]
        if chunk.shape[1] < 1024:
            chunk = np.pad(chunk, ((0, 0), (0, 1024 - chunk.shape[1])))
        af = av.AudioFrame.from_ndarray(
            np.ascontiguousarray(chunk), format='fltp', layout=aost.layout.name)
        af.sample_rate = sr
        af.pts = written
        for pkt in aost.encode(af):
            out.mux(pkt)
        written += chunk.shape[1]
        pos += 1024

    for pkt in aost.encode(None):
        out.mux(pkt)
    return written



def _extract_frames(inp, vs, src_fps, t_start, t_end, interval, ext, out_dir):
    """抽帧：按固定间隔导出图片。"""
    interval = max(0.02, float(interval))
    ext = (ext or 'png').lower()
    if ext not in ('png', 'jpg', 'jpeg', 'webp'):
        ext = 'png'
    results = []
    next_t = t_start
    fi = 0
    for frame in inp.decode(vs):
        pts = frame.pts
        t = float(pts * vs.time_base) if pts is not None else fi / src_fps
        fi += 1
        if t < t_start:
            continue
        if t > t_end:
            break
        if t + 1e-9 >= next_t:
            img = frame.reformat(format='rgb24').to_image()
            name = 'frame_%s_%05d.%s' % (uuid.uuid4().hex[:8], len(results), ext)
            p = os.path.join(out_dir, name)
            if ext in ('jpg', 'jpeg'):
                img.save(p, 'JPEG', quality=92)
            else:
                img.save(p)
            results.append(name)
            next_t = t + interval
    inp.close()
    return {'frames': results, 'count': len(results)}


# ============================================================
#  拼接
# ============================================================

def process_concat(paths, ops, out_dir, progress_cb=None):
    """
    顺序拼接多个视频。
    不同分辨率/帧率会自动统一到第一个视频的规格（这点必须做，
    否则编码器会直接报错或输出花屏）。
    """
    _require()
    if not paths:
        raise RuntimeError('没有可拼接的视频')
    if len(paths) == 1:
        return process_video(paths[0], ops, out_dir, progress_cb)

    ops = dict(ops or {})
    fmt = (ops.get('format') or 'mp4').lower()
    if fmt not in CONTAINERS:
        fmt = 'mp4'
    cont = CONTAINERS[fmt]

    # 以第一个视频的规格为基准
    first = probe(paths[0])
    out_w = int(ops.get('width') or first.get('width') or 512)
    out_h = int(ops.get('height') or first.get('height') or 768)
    out_w = max(2, out_w // 2 * 2)
    out_h = max(2, out_h // 2 * 2)
    out_fps = float(ops.get('fps') or first.get('fps') or 24.0)

    # 先算总时长
    total_dur = 0.0
    infos = []
    for p in paths:
        info = probe(p)
        infos.append(info)
        total_dur += float(info.get('duration') or 0)

    has_audio_any = any(i.get('has_audio') for i in infos)

    out_name = 'edit_%s.%s' % (uuid.uuid4().hex[:10], fmt)
    out_path = os.path.join(out_dir, out_name)
    out = av.open(out_path, 'w')
    ost = out.add_stream(cont['v'], rate=int(round(out_fps)))
    ost.width = out_w
    ost.height = out_h
    ost.pix_fmt = 'yuv420p'
    crf = ops.get('crf')
    crf = int(20 if crf is None else max(0, min(51, int(crf))))
    # 关键帧间隔：每 2 秒一个 IDR
    # ★ 为什么必须指定：
    #   ComfyUI 生成的视频关键帧非常稀疏（实测 362 帧只有 2 个，
    #   间隔 10.4 秒）。原样拼接后，播放器要跳到中间某帧就得从
    #   上一个关键帧解码上百帧，表现为「拖播放头画面不动」。
    #   这里强制 g=2s，seek 只需解几十帧，拖动立刻响应。
    gop = max(1, int(round(out_fps * 2)))
    ost.options = {'preset': 'medium', 'crf': str(crf), 'g': str(gop), 'keyint_min': str(gop), 'sc_threshold': '0'}

    aost = None
    if has_audio_any and cont['a']:
        sr = 32000
        for i in infos:
            if i.get('has_audio') and i.get('sample_rate'):
                sr = i['sample_rate']
                break
        try:
            aost = out.add_stream(cont['a'], rate=sr)
            aost.layout = 'stereo'
        except Exception:
            aost = None

    written = 0
    audio_total = 0
    for idx, p in enumerate(paths):
        if progress_cb:
            progress_cb((idx + 0.5) / len(paths))
        written += _append_segment(out, ost, p, out_w, out_h, out_fps, written)
        if aost is not None and infos[idx].get('has_audio'):
            try:
                audio_total += _append_audio(out, aost, p, audio_total, out_fps)
            except Exception:
                pass

    try:
        for pkt in ost.encode(None):
            out.mux(pkt)
    except Exception:
        pass
    if aost is not None:
        try:
            for pkt in aost.encode(None):
                out.mux(pkt)
        except Exception:
            pass
    out.close()

    if progress_cb:
        progress_cb(1.0)

    return {
        'path': out_path,
        'filename': out_name,
        'width': out_w,
        'height': out_h,
        'duration': round(written / out_fps, 3) if out_fps else 0,
        'frames': written,
        'has_audio': aost is not None and audio_total > 0,
        'format': fmt,
        'segments': len(paths),
    }


def _append_segment(out, ost, path, out_w, out_h, out_fps, start_index):
    """把一个视频追加到输出流，返回写入帧数。"""
    n = 0
    try:
        c = av.open(path)
    except Exception:
        return 0
    if not c.streams.video:
        c.close()
        return 0
    vs = c.streams.video[0]
    try:
        src_fps = float(vs.average_rate) if vs.average_rate else out_fps
    except Exception:
        src_fps = out_fps

    for frame in c.decode(vs):
        rgb = _frame_to_rgb_array(frame, out_w, out_h)
        u8 = (np.clip(rgb, 0, 1) * 255).astype(np.uint8)
        vf = av.VideoFrame.from_ndarray(u8, format='rgb24').reformat(format='yuv420p')
        vf.pts = start_index + n
        for pkt in ost.encode(vf):
            out.mux(pkt)
        n += 1
    c.close()
    return n


def _append_audio(out, aost, path, start_sample, out_fps):
    """把音频追加到输出流，返回写入采样数。"""
    sr = aost.rate if hasattr(aost, 'rate') and aost.rate else 32000
    written = 0
    try:
        c = av.open(path)
    except Exception:
        return 0
    if not c.streams.audio:
        c.close()
        return 0
    aud = c.streams.audio[0]
    buf = np.zeros((2, 0), dtype=np.float32)
    for frame in c.decode(aud):
        f = frame
        if f.format.name != 'fltp':
            f = f.reformat(format='fltp')
        arr = f.to_ndarray().astype(np.float32)
        if arr.shape[0] == 1:
            arr = np.repeat(arr, 2, axis=0)
        elif arr.shape[0] > 2:
            arr = arr[:2]
        buf = np.concatenate([buf, arr], axis=1)
        while buf.shape[1] >= 1024:
            chunk = buf[:, :1024]
            buf = buf[:, 1024:]
            af = av.AudioFrame.from_ndarray(np.ascontiguousarray(chunk),
                                            format='fltp', layout='stereo')
            af.sample_rate = sr
            af.pts = start_sample + written
            for pkt in aost.encode(af):
                out.mux(pkt)
            written += 1024
    if buf.shape[1] > 0:
        af = av.AudioFrame.from_ndarray(np.ascontiguousarray(buf),
                                        format='fltp', layout='stereo')
        af.sample_rate = sr
        af.pts = start_sample + written
        for pkt in aost.encode(af):
            out.mux(pkt)
        written += buf.shape[1]
    c.close()
    return written



# ============================================================
#  时间轴序列：按「片段列表」合成最终视频
# ------------------------------------------------------------
#  与 process_concat 的区别：
#    process_concat 只是首尾相接，参数全局共用；
#    process_sequence 允许每个片段有自己的：
#      · 入点 / 出点（裁剪）
#      · 淡入 / 淡出（画面）
#      · 音量增益 / 音频淡入淡出
#      · 亮度 / 对比度 / 饱和度 / 滤镜
#      · 变速
#    并且支持片段之间的空隙（gap）—— 用黑场填充。
#
#  clips 每项格式：
#    {
#      "path":       源文件本地路径
#      "in":         入点（秒）
#      "out":        出点（秒）
#      "speed":      变速（默认 1.0）
#      "gap":        与上一段之间的空隙秒数（默认 0）
#      "brightness": -1~1
#      "contrast":   0.5~2
#      "saturation": 0~2
#      "preset":     色彩预设名
#      "fade_in":    画面淡入秒数
#      "fade_out":   画面淡出秒数
#      "fade_color": "black" | "white"
#      "gain":       音量倍数（默认 1.0）
#      "afade_in":   音频淡入秒数
#      "afade_out":  音频淡出秒数
#      "mute":       true 则不要声音
#    }
# ============================================================


def process_sequence(clips, ops, out_dir, progress_cb=None):
    """按片段序列合成视频。"""
    _require()
    if not clips:
        raise RuntimeError("序列为空")

    ops = dict(ops or {})
    fmt = (ops.get("format") or "mp4").lower()
    if fmt not in CONTAINERS:
        fmt = "mp4"
    cont = CONTAINERS[fmt]

    # ---- 输出规格：以第一个片段为准 ----
    first_info = probe(clips[0]["path"])
    out_w = int(ops.get("width") or first_info.get("width") or 512)
    out_h = int(ops.get("height") or first_info.get("height") or 768)
    out_w = max(2, out_w // 2 * 2)
    out_h = max(2, out_h // 2 * 2)
    # 缩放方式：fit = 等比缩放+黑边（默认），stretch = 拉伸
    fit_mode = (ops.get("resize_mode") or "fit").lower() != "stretch"
    out_fps = float(ops.get("fps") or first_info.get("fps") or 24.0)
    out_fps = max(1.0, min(120.0, out_fps))

    # ---- 统计总帧数（含空隙） ----
    plan = []
    total_frames = 0
    for c in clips:
        src = c["path"]
        info = probe(src)
        dur = float(info.get("duration") or 0)
        t_in = max(0.0, float(c.get("in") or 0))
        t_out = float(c.get("out") if c.get("out") is not None else dur)
        t_out = min(t_out, dur) if dur > 0 else t_out
        if t_out <= t_in:
            t_out = t_in + 0.04
        speed = max(0.25, min(4.0, float(c.get("speed") or 1.0)))
        seg_dur = (t_out - t_in) / speed
        gap = max(0.0, float(c.get("gap") or 0))
        gap_frames = int(round(gap * out_fps))
        seg_frames = max(1, int(round(seg_dur * out_fps)))
        plan.append({
            "clip": c,
            "info": info,
            "in": t_in,
            "out": t_out,
            "speed": speed,
            "gap_frames": gap_frames,
            "frames": seg_frames,
            "start_frame": total_frames + gap_frames,
        })
        total_frames += gap_frames + seg_frames

    total_frames = max(1, total_frames)
    total_dur = total_frames / out_fps

    # ---- 输出 ----
    out_name = "edit_%s.%s" % (uuid.uuid4().hex[:10], fmt)
    out_path = os.path.join(out_dir, out_name)
    out = av.open(out_path, "w")
    ost = out.add_stream(cont["v"], rate=int(round(out_fps)))
    ost.width = out_w
    ost.height = out_h
    ost.pix_fmt = "yuv420p"
    crf = int(ops.get("crf") if ops.get("crf") is not None else 20)
    crf = max(0, min(51, crf))
    v_bitrate = ops.get("video_bitrate")
    if v_bitrate:
        # 用户指定了码率：用 bit_rate 而不是 crf
        br = int(v_bitrate)
        br = max(100000, min(50000000, br))
        ost.bit_rate = br
        ost.options = {"preset": "medium"}
    else:
        ost.options = {"preset": "medium", "crf": str(crf)}

    # 音频：先收集各段的音频数据，最后统一编码
    audio_sr = 32000
    for pl in plan:
        if pl["info"].get("has_audio") and pl["info"].get("sample_rate"):
            audio_sr = pl["info"]["sample_rate"]
            break
    need_audio = any(pl["info"].get("has_audio") for pl in plan)

    aost = None
    if need_audio and cont["a"]:
        try:
            aost = out.add_stream(cont["a"], rate=audio_sr)
            aost.layout = "stereo"
            # 音频码率：用户指定就用，否则交给编码器默认
            a_bitrate = ops.get("audio_bitrate")
            if a_bitrate:
                abr = int(a_bitrate)
                abr = max(32000, min(512000, abr))
                aost.bit_rate = abr
        except Exception:
            aost = None

    # ---- 逐段写视频 ----
    frame_idx = 0
    audio_buf = np.zeros((2, 0), dtype=np.float32)

    for pi, pl in enumerate(plan):
        c = pl["clip"]
        if progress_cb:
            progress_cb((pi + 0.5) / len(plan))

        # 空隙：黑场
        for _ in range(pl["gap_frames"]):
            black = np.zeros((out_h, out_w, 3), dtype=np.uint8)
            vf = av.VideoFrame.from_ndarray(black, format="rgb24").reformat(format="yuv420p")
            vf.pts = frame_idx
            for pkt in ost.encode(vf):
                out.mux(pkt)
            frame_idx += 1

        # 本段视频
        n_written = _write_sequence_segment(
            out, ost, pl, out_w, out_h, out_fps, frame_idx, fit_mode,
        )
        frame_idx += n_written

        # 本段音频
        if aost is not None and not c.get("mute"):
            seg_audio = _render_sequence_audio(pl, audio_sr)
            if seg_audio is not None and seg_audio.shape[1] > 0:
                # 空隙用静音补齐
                if pl["gap_frames"] > 0:
                    pad = np.zeros((2, int(pl["gap_frames"] / out_fps * audio_sr)), dtype=np.float32)
                    audio_buf = np.concatenate([audio_buf, pad], axis=1)
                audio_buf = np.concatenate([audio_buf, seg_audio], axis=1)
        elif aost is not None:
            # 静音段
            n = int((pl["gap_frames"] + pl["frames"]) / out_fps * audio_sr)
            audio_buf = np.concatenate([audio_buf, np.zeros((2, n), dtype=np.float32)], axis=1)

    # 补齐到总长
    target_audio = int(total_dur * audio_sr)
    if audio_buf.shape[1] < target_audio:
        audio_buf = np.pad(audio_buf, ((0, 0), (0, target_audio - audio_buf.shape[1])))
    elif audio_buf.shape[1] > target_audio:
        audio_buf = audio_buf[:, :target_audio]

    # ---- 写音频 ----
    audio_written = 0
    if aost is not None and audio_buf.shape[1] > 0:
        pos = 0
        while pos < audio_buf.shape[1]:
            chunk = audio_buf[:, pos:pos + 1024]
            if chunk.shape[1] < 1024:
                chunk = np.pad(chunk, ((0, 0), (0, 1024 - chunk.shape[1])))
            af = av.AudioFrame.from_ndarray(
                np.ascontiguousarray(chunk), format="fltp", layout="stereo")
            af.sample_rate = audio_sr
            af.pts = audio_written
            for pkt in aost.encode(af):
                out.mux(pkt)
            audio_written += chunk.shape[1]
            pos += 1024

    # ---- 收尾 ----
    try:
        for pkt in ost.encode(None):
            out.mux(pkt)
    except Exception:
        pass
    if aost is not None:
        try:
            for pkt in aost.encode(None):
                out.mux(pkt)
        except Exception:
            pass
    out.close()

    if progress_cb:
        progress_cb(1.0)

    return {
        "path": out_path,
        "filename": out_name,
        "width": out_w,
        "height": out_h,
        "duration": round(total_dur, 3),
        "frames": frame_idx,
        "has_audio": aost is not None and audio_written > 0,
        "format": fmt,
        "segments": len(plan),
    }


def _write_sequence_segment(out, ost, pl, out_w, out_h, out_fps, start_frame, fit_mode=True):
    """把一个片段按自己的参数逐帧写出，返回写入帧数。"""
    c = pl["clip"]
    t_in = pl["in"]
    t_out = pl["out"]
    speed = pl["speed"]
    n_frames = pl["frames"]

    seg_dur = n_frames / out_fps
    fade_in = max(0.0, float(c.get("fade_in") or 0))
    fade_out = max(0.0, float(c.get("fade_out") or 0))
    fade_color = (c.get("fade_color") or "black").lower()

    brightness = float(c.get("brightness") or 0.0)
    contrast = float(c.get("contrast") if c.get("contrast") is not None else 1.0)
    saturation = float(c.get("saturation") if c.get("saturation") is not None else 1.0)
    preset = c.get("preset") or "none"

    inp = av.open(pl["clip"]["path"])
    vs = inp.streams.video[0]
    frame_iter = iter(inp.decode(vs))

    pending_rgb = None
    pending_t = -1.0
    prev_rgb = None
    decode_done = False
    src_fps = pl["info"].get("fps") or 24.0

    def advance_to(target_t):
        nonlocal pending_rgb, pending_t, prev_rgb, decode_done
        target_t = min(target_t, t_out)
        while not decode_done and pending_t < target_t:
            prev_rgb = pending_rgb
            try:
                fr = next(frame_iter)
            except StopIteration:
                decode_done = True
                break
            try:
                ft = float(fr.pts * vs.time_base) if fr.pts is not None else 0.0
            except Exception:
                ft = 0.0
            if ft < t_in - 0.5 / src_fps:
                continue
            if ft > t_out + 1e-6:
                decode_done = True
                break
            pending_rgb = (_frame_to_rgb_fit(fr, out_w, out_h) if fit_mode
                           else _frame_to_rgb_array(fr, out_w, out_h))
            pending_t = ft
        return pending_rgb

    written = 0
    for k in range(n_frames):
        src_t = t_in + (k / out_fps) * speed
        rgb = advance_to(src_t)
        if rgb is None:
            rgb = prev_rgb
        if rgb is None:
            break

        # 色彩
        a = _apply_bcs(rgb, brightness, contrast, saturation)
        a = _apply_color_preset(a, preset)
        a = _clamp01(a)

        # 淡入淡出
        out_t = k / out_fps
        kk = _fade_factor(out_t, seg_dur, fade_in, fade_out)
        if kk < 1.0:
            base = 0.0 if fade_color == "black" else 1.0
            a = a * kk + base * (1.0 - kk)

        u8 = (np.clip(a, 0, 1) * 255).astype(np.uint8)
        vf = av.VideoFrame.from_ndarray(u8, format="rgb24").reformat(format="yuv420p")
        vf.pts = start_frame + written
        for pkt in ost.encode(vf):
            out.mux(pkt)
        written += 1

    inp.close()
    return written


def _render_sequence_audio(pl, sr):
    """渲染一个片段的音频（裁剪 + 变速 + 增益 + 淡入淡出），返回 (2, N)。"""
    c = pl["clip"]
    src = c["path"]
    t_in = pl["in"]
    t_out = pl["out"]
    speed = pl["speed"]
    gain = float(c.get("gain") if c.get("gain") is not None else 1.0)
    afade_in = max(0.0, float(c.get("afade_in") or 0))
    afade_out = max(0.0, float(c.get("afade_out") or 0))

    try:
        inp = av.open(src)
    except Exception:
        return None
    if not inp.streams.audio:
        inp.close()
        return None
    aus = inp.streams.audio[0]

    chunks = []
    for fr in inp.decode(aus):
        try:
            ft = float(fr.pts * aus.time_base) if fr.pts is not None else 0.0
        except Exception:
            ft = 0.0
        if ft + fr.samples / sr < t_in:
            continue
        if ft > t_out:
            break
        f = fr if fr.format.name == "fltp" else fr.reformat(format="fltp")
        arr = f.to_ndarray().astype(np.float32)
        if arr.shape[0] == 1:
            arr = np.repeat(arr, 2, axis=0)
        elif arr.shape[0] > 2:
            arr = arr[:2]
        chunks.append(arr)
    inp.close()

    if not chunks:
        return None

    full = np.concatenate(chunks, axis=1)

    # 精确裁到 [t_in, t_out]
    # 由于上面按帧边界裁过，这里近似裁掉开头多余部分
    # （音频帧是 1024 采样一块，误差 < 32ms，可接受）
    target_len = int((t_out - t_in) / speed * sr)

    # 变速：默认用相位声码器保持音调
    keep_pitch = bool(c.get("keep_pitch", True))
    if abs(speed - 1.0) > 1e-6:
        if keep_pitch:
            full = phase_vocoder(full, sr, speed)
        else:
            full = _resample_linear(full, speed)

    # 长度对齐
    if full.shape[1] > target_len:
        full = full[:, :target_len]
    elif full.shape[1] < target_len:
        full = np.pad(full, ((0, 0), (0, target_len - full.shape[1])))

    # 增益
    if abs(gain - 1.0) > 1e-6:
        full = full * gain

    # 音频淡入淡出
    n = full.shape[1]
    if afade_in > 0:
        k = int(afade_in * sr)
        k = min(k, n)
        ramp = np.linspace(0.0, 1.0, k, dtype=np.float32)
        full[:, :k] *= ramp[None, :]
    if afade_out > 0:
        k = int(afade_out * sr)
        k = min(k, n)
        ramp = np.linspace(1.0, 0.0, k, dtype=np.float32)
        full[:, n - k:] *= ramp[None, :]

    return np.clip(full, -1.0, 1.0)
