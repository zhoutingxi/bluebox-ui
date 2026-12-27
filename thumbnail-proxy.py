#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地缩略图代理服务

作用：
  浏览器直接把 8~12MB 的大图 fetch 下来再缩放，在最大化/全屏等
  内存吃紧的场景下会失败（createImageBitmap 报 could not be decoded，
  img 绘制只画出一部分）。
  本服务替你完成「下载 + 缩小」，浏览器只拿到一张几百 KB 的小图。

用法：
  python thumbnail-proxy.py            # 默认端口 8189
  python thumbnail-proxy.py 8190       # 指定端口

接口：
  GET http://127.0.0.1:8189/thumb?url=<原始图片URL>&max=1024
     -> 返回缩放后的 PNG（长边不超过 max）

  只允许代理到 127.0.0.1/localhost 的图片地址，避免被滥用。
"""

import io
import os
import sys
import time
import json
import tempfile
import uuid
import http.client
import subprocess
import threading
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from PIL import Image
except ImportError:
    print('[ERROR] 需要 Pillow：pip install Pillow')
    sys.exit(1)

# ★ 视频编辑模块（纯 ComfyUI 官方依赖：av / numpy / Pillow）
#   导入失败不影响缩略图功能，单独降级处理。
# 确保脚本所在目录在 sys.path 里，才能 import 同目录的 video_edit
# （从其它工作目录启动时，脚本目录不会自动加入搜索路径）
_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

try:
    import video_edit
except Exception as _ve_err:
    video_edit = None
    print('[WARN] video edit unavailable: %s' % _ve_err)


MAX_EDGE_DEFAULT = 1024
# 长边上限。链路图大图弹窗请求 2048，实际一直被这里钳制到 2048；
# 放宽到 4096 后弹窗能用更清晰的图。
# 代价：解码位图从约 11MB 增到约 45MB，缩放仍由 CSS transform 完成，
# 不影响交互流畅度。
MAX_EDGE_LIMIT = 4096
ALLOWED_HOSTS = ('127.0.0.1', 'localhost', '::1')

# ★ 上游并发限流。
#   实测：Python 直接并发向 ComfyUI /view 发 6 个请求，
#   会偶发某个请求拿到空响应（read() 返回 0 字节），
#   Pillow 随后报 unrecognized/broken data stream。
#   ComfyUI 的静态文件服务对高并发不稳定。
#   这里用信号量把「同时访问上游」的数量限制在 2 个，
#   上游压力降下来后就不再出现坏响应。
_UPSTREAM_SEM = threading.Semaphore(2)

# ★ Pillow 解码锁。
#   实测：_fetch_remote 拿到的字节完全正确（长度、PNG 头、IEND 尾部都正常），
#   但 6 个线程并发执行 Image.open(...).load() 时，
#   稳定出现 2 个 "broken data stream when reading image file"。
#   说明 Pillow 的 load()/resize() 在多线程下不安全。
#   这里把「解码 + 缩放 + 编码」整段用锁串起来。
#   缩放一张 1024 长边的图只需几十毫秒，串行开销可以接受；
#   真正耗时的网络下载仍然并发进行。
_PIL_LOCK = threading.Lock()


# ============================================================
#  「点执行自动拉起 ComfyUI」支持
#  ------------------------------------------------------------
#  浏览器的沙箱不允许网页运行本地程序，所以由本服务代为启动。
#
#  安全防护（必须全开，否则等于给任意网站开了后门）：
#    1. 只接受来自本工具页面的 Origin（见 ALLOWED_ORIGINS）
#    2. 绝不能接受任意命令 —— 只允许启动固定名字的启动脚本
#    3. 启动的历史记录只存「ComfyUI 根目录」，不接受任意路径
#    4. 同一时刻只允许一个启动流程
# ============================================================

# 允许调用启动接口的页面来源
ALLOWED_ORIGINS = (
    'http://127.0.0.1:8080',
    'http://localhost:8080',
)

# 只允许在这些文件名中挑选启动器（全部位于 ComfyUI 根目录下）
LAUNCHER_CANDIDATES = ('run_nvidia_gpu.bat', 'run_cpu.bat')

COMFY_PORT = 8188
COMFY_READY_TIMEOUT = 240          # 等待就绪的最长秒数
_LAUNCH_LOCK = threading.Lock()    # 同一时刻只允许一个启动流程
_launch_state = {'running': False, 'last_error': ''}

# 记录最近一次使用的 ComfyUI 目录（存盘，跨会话保留）
_HERE = os.path.dirname(os.path.abspath(__file__))
LASTRUN_FILE = os.path.join(_HERE, '.comfyui-last-used')


def _port_open(port, host='127.0.0.1', timeout=0.4):
    """端口是否可连接（用来判断 ComfyUI 是否已就绪）"""
    import socket
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect((host, port))
        return True
    except Exception:
        return False
    finally:
        try:
            s.close()
        except Exception:
            pass


def _is_valid_comfy_root(path):
    """校验一个目录是否真的是 ComfyUI 根目录（含启动脚本）"""
    if not path:
        return False
    if not os.path.isdir(path):
        return False
    for bat in LAUNCHER_CANDIDATES:
        if os.path.isfile(os.path.join(path, bat)):
            return True
    return False


def _pick_launcher(root):
    """在 ComfyUI 根目录里挑一个启动脚本，优先 GPU 版"""
    for bat in LAUNCHER_CANDIDATES:
        p = os.path.join(root, bat)
        if os.path.isfile(p):
            return p
    return None


def _remember_root(root):
    try:
        with open(LASTRUN_FILE, 'w', encoding='utf-8') as f:
            f.write(root)
    except Exception:
        pass


def _recall_root():
    """读回上次使用的目录；已失效则返回空"""
    try:
        with open(LASTRUN_FILE, 'r', encoding='utf-8') as f:
            root = f.read().strip()
    except Exception:
        return ''
    if _is_valid_comfy_root(root):
        return root
    return ''


def _discover_comfy_roots():
    """扫描机器上所有 ComfyUI 根目录（与 find-comfyui.ps1 逻辑一致）"""
    found = []

    def add(path):
        if _is_valid_comfy_root(path):
            full = os.path.abspath(path)
            if full not in found:
                found.append(full)

    # 本服务所在目录的上一级 / 同级
    add(os.path.join(_HERE, 'ComfyUI_windows_portable'))
    add(os.path.join(os.path.dirname(_HERE), 'ComfyUI_windows_portable'))

    # 各盘符根目录
    for letter in 'CDEFGHIJKLMNOPQRSTUVWXYZ':
        drive = '%s:\\' % letter
        if not os.path.isdir(drive):
            continue
        add(os.path.join(drive, 'ComfyUI_windows_portable'))
        # 以 ComfyUI 开头的目录（含其下一层）
        try:
            for name in os.listdir(drive):
                if not name.lower().startswith('comfyui'):
                    continue
                p = os.path.join(drive, name)
                if not os.path.isdir(p):
                    continue
                add(p)
                try:
                    for sub in os.listdir(p):
                        sp = os.path.join(p, sub)
                        if sub.lower().startswith('comfyui') and os.path.isdir(sp):
                            add(sp)
                except Exception:
                    pass
        except Exception:
            pass

    return found


def _launch_comfyui_blocking(root):
    """启动 ComfyUI 并等待端口就绪。供后台线程调用。"""
    global _launch_state
    try:
        bat = _pick_launcher(root)
        if not bat:
            _launch_state['last_error'] = 'no launcher found in %s' % root
            return

        # 已经在运行就不重复启动
        if _port_open(COMFY_PORT):
            _launch_state['last_error'] = ''
            _remember_root(root)
            return

        # ★ 用 cmd /c start 启动，而不是直接 Popen 批处理。
        #   原因：run_nvidia_gpu.bat 末尾有 `pause`，在无控制台句柄的
        #   后台环境里会立即失败退出，进程起来又马上消失。
        #   用 start 会新开一个真正的控制台窗口，用户能看到输出、
        #   也能自己关闭它，行为与手动双击一致。
        try:
            subprocess.Popen(
                'start "" cmd /c "%s"' % os.path.basename(bat),
                cwd=root,
                shell=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception as e:
            _launch_state['last_error'] = 'spawn failed: %s' % e
            return
        _remember_root(root)

        # 轮询等待端口就绪
        import time as _t
        waited = 0
        while waited < COMFY_READY_TIMEOUT:
            if _port_open(COMFY_PORT):
                _launch_state['last_error'] = ''
                return
            _t.sleep(1.0)
            waited += 1

        _launch_state['last_error'] = 'timeout waiting for port %d' % COMFY_PORT
    except Exception as e:
        _launch_state['last_error'] = str(e)
    finally:
        _launch_state['running'] = False


def _fetch_chunked(target, chunk_size=4 * 1024 * 1024):
    """用 HTTP Range 分块下载，绕过 ComfyUI 大文件传输损坏。

    ★ 问题（2026-12 实测，ComfyUI 0.42.0）：
      对超过约 20MB 的文件，/view 返回的 Content-Length 正确，
      但【内容】每次都不一样 —— 同一个文件连续请求 5 次，
      得到 5 个不同的 MD5，其中只有偶尔几次是正确的。
      串行请求、加间隔、加锁都无法避免，说明是服务端的问题。

      验证数据：
        3MB  文件：5/5 正确
        16MB 文件：5/5 正确
        22MB 文件：0/5 正确
        31MB 文件：1/5 正确

      Pillow 因此报 broken data stream / unrecognized data stream。

    ★ 解决：
      ComfyUI 的 /view 支持 Range 请求（返回 206 + Content-Range）。
      实测把 31MB 文件切成 8 块（每块 4MB）下载再拼接，
      MD5 与磁盘文件完全一致，耗时仅 0.36s。

      小块能可靠传输，大块不行 —— 推测与 aiohttp 的发送缓冲
      或 Windows 下的套接字分片有关，这里不去深究根因，
      直接用小请求规避。

    ★ 为什么固定 4MB：
      足够小，能稳定避开损坏阈值；
      足够大，31MB 文件也只需 8 次请求，总耗时仍在 1 秒内。
    """
    pu = urllib.parse.urlparse(target)
    if pu.scheme not in ('http', 'https'):
        raise ValueError('unsupported scheme')
    host = pu.hostname
    port = pu.port or (443 if pu.scheme == 'https' else 80)
    path = pu.path or '/'
    if pu.query:
        path += '?' + pu.query

    def _req(rng=None):
        if pu.scheme == 'https':
            import ssl
            c = http.client.HTTPSConnection(
                host, port, timeout=60,
                context=ssl.create_default_context())
        else:
            c = http.client.HTTPConnection(host, port, timeout=60)
        headers = {
            'User-Agent': 'thumb-proxy/1.0',
            'Accept': '*/*',
            'Connection': 'close',
        }
        if rng:
            headers['Range'] = 'bytes=%d-%d' % rng
        c.request('GET', path, headers=headers)
        r = c.getresponse()
        return c, r

    # 第一次请求：探测总长度，并拿了第一块
    conn, resp = _req((0, chunk_size - 1))
    try:
        if resp.status == 206:
            cr = resp.getheader('Content-Range') or ''
            # 形如 bytes 0-4194303/31293212
            total = None
            try:
                total = int(cr.rsplit('/', 1)[1])
            except Exception:
                total = None
            first = resp.read()
            if total is None:
                raise ValueError('bad content-range: %r' % cr)

            parts = [first]
            pos = len(first)
            while pos < total:
                end = min(pos + chunk_size - 1, total - 1)
                c2, r2 = _req((pos, end))
                try:
                    if r2.status not in (200, 206):
                        raise ValueError('chunk status %d' % r2.status)
                    d = r2.read()
                    if not d:
                        raise ValueError('empty chunk at %d' % pos)
                    parts.append(d)
                    pos += len(d)
                finally:
                    try:
                        c2.close()
                    except Exception:
                        pass

            raw = b''.join(parts)
            if len(raw) != total:
                raise ValueError('chunked size mismatch: %d != %d'
                                 % (len(raw), total))
            return raw

        # 服务端不支持 Range（返回 200 全文）
        if resp.status != 200:
            raise ValueError('upstream status %d' % resp.status)
        return resp.read()
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _fetch_remote(target, attempts=4):
    """下载上游图片，带并发限流、重试与完整性校验。

    ★ 为什么用 http.client 而不是 urllib：
      多线程并发时 urllib 会复用内部 opener 状态，实测出现
      「Content-Length 正确但内容损坏」的情况。

    ★ 为什么要限流（信号量）：
      实测直接向 ComfyUI /view 并发 6 个请求时，
      偶发某个请求拿到 0 字节的空响应，
      Pillow 随后报 unrecognized/broken data stream。
      ComfyUI 的静态文件服务对高并发不稳定。
      这里限制同时只有 2 个请求访问上游。

    ★ 为什么要校验尾部：
      即使限流，仍可能有截断响应。校验 Content-Length、
      PNG IEND / JPEG FFD9 尾部标记，不一致就重试。
    """
    pu = urllib.parse.urlparse(target)
    if pu.scheme not in ('http', 'https'):
        raise ValueError('unsupported scheme')
    host = pu.hostname
    port = pu.port or (443 if pu.scheme == 'https' else 80)
    path = pu.path or '/'
    if pu.query:
        path += '?' + pu.query

    last_err = None
    with _UPSTREAM_SEM:
        for i in range(attempts):
            conn = None
            try:
                # ★ 优先走分块下载：大文件（>20MB）整体下载内容会损坏，
                #   详见 _fetch_chunked 的说明。
                try:
                    raw = _fetch_chunked(target)
                    if raw:
                        return raw
                except Exception as e_chunk:
                    # 分块失败则回落到整体下载，保留原有兼容性
                    last_err = e_chunk

                if pu.scheme == 'https':
                    import ssl
                    conn = http.client.HTTPSConnection(
                        host, port, timeout=30,
                        context=ssl.create_default_context())
                else:
                    conn = http.client.HTTPConnection(host, port, timeout=30)

                conn.request('GET', path, headers={
                    'User-Agent': 'thumb-proxy/1.0',
                    'Accept': '*/*',
                    'Connection': 'close',
                })
                resp = conn.getresponse()
                if resp.status != 200:
                    raise ValueError('upstream status %d' % resp.status)
                expected = resp.getheader('Content-Length')
                raw = resp.read()

                # 空响应：ComfyUI 在高并发下偶发返回 0 字节
                if not raw:
                    raise ValueError('empty response from upstream')

                if expected is not None and int(expected) != len(raw):
                    raise ValueError('length mismatch: got %d expect %s'
                                     % (len(raw), expected))

                if raw[:8] == b'\x89PNG\r\n\x1a\n':
                    if b'IEND' not in raw[-12:]:
                        raise ValueError('PNG tail incomplete')
                elif raw[:2] == b'\xff\xd8':
                    if raw[-2:] != b'\xff\xd9':
                        raise ValueError('JPEG tail incomplete')

                return raw

            except Exception as e:
                last_err = e
                if i < attempts - 1:
                    time.sleep(0.2 * (i + 1))
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass

    raise last_err


class ThumbHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        # 精简日志：只打印缩略图请求
        pass

    def _cors(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', '*')

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    # ----------------------------------------------------------------
    #  视频编辑
    # ----------------------------------------------------------------

    #: 视频编辑输出目录（应用启动时创建）
    _vedit_dir = None

    @classmethod
    def ensure_vedit_dir(cls):
        if cls._vedit_dir is None:
            d = os.path.join(tempfile.gettempdir(), 'bluebox_video_edit')
            os.makedirs(d, exist_ok=True)
            cls._vedit_dir = d
        return cls._vedit_dir

    # ----------------------------------------------------------------
    #  上传本地视频（供编辑器处理）
    # ----------------------------------------------------------------

    # ----------------------------------------------------------------
    #  云端模型（OpenAI 兼容 API 代理）
    # ----------------------------------------------------------------

    def _cloud_config_path(self):
        return os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'cloud-models.json'))

    def _cloud_state(self):
        """有状态存储：内存 dict（进程内）+ 可选磁盘 cloud-models.json（持久化）。"""
        st = getattr(ThumbHandler, '_cloud_state_mem', None)
        if st is None:
            st = {'providers': {}}
            ThumbHandler._cloud_state_mem = st
        return st

    def _cloud_disk_read(self):
        try:
            with open(self._cloud_config_path(), 'r', encoding='utf-8') as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _cloud_load(self):
        st = self._cloud_state()
        disk = self._cloud_disk_read()
        merged = {'providers': {}}
        for src in (disk, st):
            provs = src.get('providers') if isinstance(src.get('providers'), dict) else {}
            for pid, p in provs.items():
                if isinstance(p, dict):
                    merged['providers'].setdefault(pid, {}).update(p)
        st['providers'] = merged['providers']
        return merged

    def _cloud_save(self, data):
        # 内存态始终生效（代理运行账户可能对项目目录没有写权限）
        st = self._cloud_state()
        st['providers'] = dict(data.get('providers') or {})
        persisted = False
        try:
            tmp = self._cloud_config_path() + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            os.replace(tmp, self._cloud_config_path())
            persisted = True
        except Exception:
            pass
        return {'ok': True, 'persisted': persisted}

    def _cloud_mask(self, key):
        key = str(key or '')
        if len(key) > 8:
            return key[:4] + '****' + key[-4:]
        return '****' if key else ''

    def _cloud_models_public(self):
        cfg = self._cloud_load()
        providers = cfg.get('providers') if isinstance(cfg.get('providers'), dict) else {}
        out = []
        for pid, p in providers.items():
            if not isinstance(p, dict):
                continue
            out.append({
                'id': pid,
                'baseUrl': p.get('baseUrl', ''),
                'hasKey': bool(p.get('apiKey')),
                'keyMasked': self._cloud_mask(p.get('apiKey', '')),
                'smart': bool(p.get('smart')),
                'maxInput': int(p.get('maxInput') or 1024),
                'extraHeaders': p.get('extraHeaders') if isinstance(p.get('extraHeaders'), dict) else {},
            })
        return out

    def _cloud_stream(self, resp, status):
        """把上游 OpenAI 兼容流式响应原样转发给浏览器。"""
        try:
            self.send_response(status)
            self._cors()
            self.send_header('Content-Type', resp.headers.get('Content-Type') or 'text/event-stream; charset=utf-8')
            self.send_header('Cache-Control', 'no-cache')
            self.send_header('X-Accel-Buffering', 'no')
            self.send_header('Connection', 'close')
            self.end_headers()
            self.close_connection = True
            while True:
                chunk = resp.read(4096)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _cloud_request(self, body, stream):
        """转发一次 chat/completions 到上游。返回 (status, dict) 或 (200, None, raw) 或 None（已流式写出）。"""
        import urllib.request as _ur
        pid = body.get('provider', '')
        cfg = self._cloud_load()
        providers = cfg.get('providers') if isinstance(cfg.get('providers'), dict) else {}
        p = providers.get(pid)
        base = (p or {}).get('baseUrl', '')
        if not base:
            return 400, {'error': '未配置云端提供方：' + str(pid)}
        base = str(base).rstrip('/')
        url = base + '/chat/completions'
        payload = {k: v for k, v in body.items() if k != 'provider'}
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        headers = {
            'Content-Type': 'application/json',
            'Accept': 'text/event-stream' if stream else 'application/json',
            'User-Agent': 'BlueBox-UI/cloud-proxy',
        }
        key = (p or {}).get('apiKey', '')
        if key:
            headers['Authorization'] = 'Bearer ' + key
        extra = (p or {}).get('extraHeaders')
        if isinstance(extra, dict):
            for k, v in extra.items():
                try:
                    headers[str(k)] = str(v)
                except Exception:
                    pass

        req = _ur.Request(url, data=data, headers=headers, method='POST')
        timeout = 600 if stream else 180
        try:
            resp = _ur.urlopen(req, timeout=timeout)
        except _ur.HTTPError as e:
            try:
                err_body = e.read()
            except Exception:
                err_body = b''
            return e.code, {'error': 'HTTP ' + str(e.code), 'detail': err_body.decode('utf-8', 'replace')[:2000]}
        except Exception as e:
            return 502, {'error': '请求上游失败: ' + str(e)}

        try:
            if stream:
                self._cloud_stream(resp, getattr(resp, 'status', None) or 200)
                return None
            raw = resp.read(32 * 1024 * 1024)
            return 200, None, raw
        except Exception as e:
            return 502, {'error': '读取上游响应失败: ' + str(e)}
        finally:
            try:
                resp.close()
            except Exception:
                pass

    def _cloud_json(self, status, data):
        """把上游 JSON 原样返回（Content-Type 统一为 json）。"""
        raw = data if isinstance(data, (bytes, bytearray)) else json.dumps(data, ensure_ascii=False).encode('utf-8')
        try:
            self.send_response(status)
            self._cors()
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(raw)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle_cloud(self):
        """POST /cloud/chat —— 云端模型代理（OpenAI 兼容 chat/completions）。"""
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except Exception:
            length = 0
        if length <= 0 or length > 32 * 1024 * 1024:
            self._json(400, {'error': 'invalid body size'})
            return
        try:
            raw = self.rfile.read(length)
            body = json.loads(raw.decode('utf-8'))
            if not isinstance(body, dict):
                raise ValueError('body must be an object')
        except Exception as e:
            self._json(400, {'error': '请求体解析失败: ' + str(e)})
            return

        stream = bool(body.get('stream'))
        try:
            result = self._cloud_request(body, stream)
        except Exception as e:
            self._json(500, {'error': '代理异常: ' + str(e)})
            return
        # ★ 只在流式且上游成功（resp 已直接写出）时返回 None；
        #   非流式若返回 (200, None, raw) 需要把 raw 写回浏览器
        if result is None:
            return  # 流式已直接写出
        status = result[0]
        if len(result) == 2:
            self._json(status, result[1])
            return
        _, _, raw_body = result
        self._cloud_json(status, raw_body)

    def _handle_cloud_config_save(self):
        """POST /cloud/config —— 保存某个提供方的 baseUrl / apiKey。"""
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except Exception:
            length = 0
        if length <= 0 or length > 1024 * 1024:
            self._json(400, {'ok': False, 'error': 'invalid body size'})
            return
        try:
            body = json.loads(self.rfile.read(length).decode('utf-8'))
            pid = str(body.get('id') or '').strip()
            if not pid:
                raise ValueError('missing id')
        except Exception as e:
            self._json(400, {'ok': False, 'error': str(e)})
            return
        cfg = self._cloud_load()
        providers = cfg.setdefault('providers', {})
        if not isinstance(providers, dict):
            providers = {}
            cfg['providers'] = providers
        cur = providers.get(pid) if isinstance(providers.get(pid), dict) else {}
        if 'baseUrl' in body:
            cur['baseUrl'] = str(body.get('baseUrl') or '').strip()
        if 'apiKey' in body:
            new_key = str(body.get('apiKey') or '').strip()
            if new_key and new_key != '__KEEP__':
                cur['apiKey'] = new_key
        if 'smart' in body and body.get('smart'):
            cur['smart'] = True
            if 'maxInput' in body:
                try:
                    cur['maxInput'] = max(256, min(4000, int(body.get('maxInput') or 1024)))
                except Exception:
                    pass
        if 'extraHeaders' in body and isinstance(body.get('extraHeaders'), dict):
            clean = {}
            for k, v in body.get('extraHeaders').items():
                k2 = str(k).strip()
                if k2 and k2.lower() not in ('authorization', 'content-type', 'content-length', 'host'):
                    clean[k2] = str(v)
            cur['extraHeaders'] = clean
        if 'clearKey' in body and body.get('clearKey'):
            cur.pop('apiKey', None)
        providers[pid] = cur
        res = self._cloud_save(cfg)
        self._json(200, {'ok': bool(res.get('ok')), 'persisted': bool(res.get('persisted')), 'providers': self._cloud_models_public()})

    def _handle_video_upload(self):
        """
        POST /video-upload

        为什么需要这个接口：
          浏览器里上传的视频只有 blob: URL，后端拿不到也没法下载。
          （/video-edit 只接受 http(s) 地址，且 host 必须在白名单内。）
          所以改成把文件原始字节直接 POST 过来，落到临时目录，
          返回一个 token；随后调 /video-edit 时把这个 token 作为输入即可。

        请求体： 原始文件字节（application/octet-stream）
          X-Filename: 原文件名（可选，仅用于推断扩展名）

        返回：   { "ok": true, "token": "up_xxxx", "size": 123456 }
        """
        try:
            length = int(self.headers.get('Content-Length') or 0)
            # 单文件上限 512MB
            if length <= 0 or length > 512 * 1024 * 1024:
                self._json(400, {'ok': False, 'error': 'invalid body size'})
                return

            out_dir = self.ensure_vedit_dir()
            token = 'up_' + uuid.uuid4().hex[:16]

            # 扩展名从 X-Filename 推断，默认 mp4
            ext = '.mp4'
            # ★ 文件名是前端用 encodeURIComponent 编码的（中文会产生 %E4%B8%AD 这类）
            #   直接读 header 拿到的仍是百分号编码串，必须先解码再判断扩展名；
            #   否则中文文件名会导致 subsequent 处理出错。
            fname_raw = (self.headers.get("X-Filename") or "")
            try:
                fname = urllib.parse.unquote(fname_raw)
            except Exception:
                fname = fname_raw
            low = fname.lower()
            for e in ('.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi',
                      '.png', '.jpg', '.jpeg', '.webp', '.bmp'):
                if low.endswith(e):
                    ext = e
                    break

            path = os.path.join(out_dir, token + ext)

            # 分块写入，避免一次性读进内存
            CHUNK = 1024 * 1024
            remain = length
            with open(path, 'wb') as f:
                while remain > 0:
                    n = min(CHUNK, remain)
                    buf = self.rfile.read(n)
                    if not buf:
                        break
                    f.write(buf)
                    remain -= len(buf)

            size = os.path.getsize(path)
            self._json(200, {'ok': True, 'token': token, 'size': size})

        except Exception as e:
            import traceback
            traceback.print_exc()
            self._json(500, {'ok': False, 'error': str(e)})

    def _handle_video_sequence(self):
        """
        POST /video-sequence —— 按时间轴序列合成

        请求体：
          {
            "clips": [
              {"input": "up_xxx", "in": 0, "out": 3, "gap": 0,
               "brightness": 0, "gain": 1.0, "fade_in": 0.5, ...},
              ...
            ],
            "ops": {"format": "mp4", "crf": 20, "width": 512, "height": 768}
          }

        每个 clip 的 input 可以是：
          · up_xxx          —— 之前 /video-upload 上传的文件
          · http(s)://...   —— 远端地址（会先下载）
        """
        try:
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 0 or length > 256 * 1024:
                self._json(400, {'ok': False, 'error': 'invalid body size'})
                return
            raw = self.rfile.read(length)
            try:
                req = json.loads(raw.decode('utf-8'))
            except Exception as e:
                self._json(400, {'ok': False, 'error': 'bad json: %s' % e})
                return

            if video_edit is None:
                self._json(500, {'ok': False, 'error': 'video_edit module not found'})
                return

            raw_clips = req.get('clips') or []
            ops = req.get('ops') or {}
            if not raw_clips:
                self._json(400, {'ok': False, 'error': 'no clips'})
                return

            out_dir = self.ensure_vedit_dir()

            # ---- 解析每个片段的输入，转成本地路径 ----
            clips = []
            for idx, c in enumerate(raw_clips[:30]):
                inp = str(c.get("input") or "")
                if not inp:
                    self._json(400, {"ok": False,
                                     "error": "clip %d has no input" % idx})
                    return
                try:
                    if inp.startswith("up_"):
                        found = None
                        for e2 in (".mp4", ".webm", ".mkv", ".mov", ".m4v", ".avi"):
                            cand = os.path.join(out_dir, inp + e2)
                            if os.path.isfile(cand):
                                found = cand
                                break
                        if not found:
                            raise ValueError("token not found: %s" % inp)
                        path = found
                    else:
                        path = self._download_to_temp(inp, out_dir)
                except Exception as e1:
                    self._json(400, {"ok": False,
                                     "error": "clip %d: %s" % (idx, e1)})
                    return

                cc = dict(c)
                cc["path"] = path
                clips.append(cc)

            # ---- 执行 ----
            t0 = time.time()
            result = video_edit.process_sequence(clips, ops, out_dir)

            payload = {"ok": True}
            payload.update(result)
            payload.pop("path", None)
            payload["url"] = "/video-file/" + result.get("filename", "")
            payload["elapsed"] = round(time.time() - t0, 2)
            self._json(200, payload)

        except Exception as e:
            import traceback
            traceback.print_exc()
            self._json(500, {"ok": False, "error": str(e)})


    def _handle_video_proxy(self):
        """POST /video-proxy
    
        生成「预览友好版」视频：关键帧加密到每 0.5 秒一个。
    
        为什么需要：
          ComfyUI 生成的视频关键帧极稀疏（实测 15 秒只有 2 个，
          间隔 10.4 秒）。浏览器 <video> 不能像 Premiere 那样
          直接定位任意帧，只能「从最近的关键帧顺序解码」。
          拖到第 8 秒就要解 190 帧，拖动预览自然卡。
    
          把关键帧加密到 0.5 秒后，seek 只需解 12 帧，快十几倍。
    
        请求体：
          { "input": "up_xxx" | "http://..." | "/video-file/xxx" }
    
        返回：
          { "ok": true, "url": "/video-file/proxy_xxx.mp4", "elapsed": 3.2 }
        """
        try:
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 0 or length > 64 * 1024:
                self._json(400, {'ok': False, 'error': 'invalid body size'})
                return
            raw = self.rfile.read(length)
            try:
                req = json.loads(raw.decode('utf-8'))
            except Exception as e:
                self._json(400, {'ok': False, 'error': 'bad json: %s' % e})
                return
    
            if video_edit is None:
                self._json(500, {'ok': False, 'error': 'video_edit module not found'})
                return
    
            inp = str(req.get('input') or '')
            if not inp:
                self._json(400, {'ok': False, 'error': 'no input'})
                return
    
            out_dir = self.ensure_vedit_dir()
    
            # ---- 解析输入 ----
            if inp.startswith('up_'):
                local = None
                for e2 in ('.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi'):
                    cand = os.path.join(out_dir, inp + e2)
                    if os.path.isfile(cand):
                        local = cand
                        break
                if not local:
                    self._json(400, {'ok': False, 'error': 'token not found: %s' % inp})
                    return
            elif inp.startswith('/video-file/'):
                from urllib.parse import unquote as _uq
                _name = _uq(inp[len('/video-file/'):])
                if not _name or '/' in _name or '\\' in _name or '..' in _name:
                    self._json(400, {'ok': False, 'error': 'bad filename'})
                    return
                local = os.path.join(out_dir, _name)
                if not os.path.isfile(local):
                    self._json(404, {'ok': False, 'error': 'file not found: %s' % _name})
                    return
            else:
                target_url = inp
                if inp.startswith('/'):
                    target_url = 'http://127.0.0.1:8188' + inp
                try:
                    local = self._download_to_temp(target_url, out_dir)
                except Exception as e:
                    self._json(400, {'ok': False, 'error': 'download failed: %s' % e})
                    return
    
            # ---- 转码：关键帧每 0.5 秒一个 ----
            t0 = time.time()
            info = video_edit.probe(local)
            fps = float(info.get('fps') or 24)
            gop = max(1, int(round(fps * 0.5)))
    
            ops = {
                'crf': 20,
                'fps': fps,
                'resize_mode': 'fit',
                'gop_override': gop,   # 见 video_edit.process_video 的读取
            }
    
            result = video_edit.process_video(local, ops, out_dir)
            fname = os.path.basename(result.get('path') or '')
    
            # 重命名成 proxy_ 前缀，便于识别与清理
            final = 'proxy_' + uuid.uuid4().hex[:10] + '.mp4'
            fpath = os.path.join(out_dir, fname)
            fpath2 = os.path.join(out_dir, final)
            if os.path.isfile(fpath):
                try:
                    os.replace(fpath, fpath2)
                except Exception:
                    import shutil
                    shutil.copyfile(fpath, fpath2)
    
            self._json(200, {
                'ok': True,
                'url': '/video-file/' + final,
                'gop': gop,
                # ★ 回传源帧率：前端「导出帧率 = 跟随源」需要它，
                #   否则只能让用户自己猜源视频是多少帧。
                'src_fps': round(fps, 3),
                'duration': result.get('duration'),
                'elapsed': round(time.time() - t0, 2),
            })
        except Exception as e:
            import traceback
            traceback.print_exc()
            self._json(500, {'ok': False, 'error': str(e)})
    
    
    def _handle_video_frame(self):
        """POST /video-frame
    
        请求体 JSON：
          {
            "input":  "up_xxx" | "http://...",   // 素材
            "time":   12.34,                   // 截取时间点（秒）
            "ops":    {...}                    // 可选：亮度/对比度/饱和度/预设
          }
    
        返回：
          { "ok": true, "url": "/video-file/frame_xxx.png", "width":.., "height":.. }
    
        为什么需要这个接口：
          ComfyUI 的视频地址跨域，且响应头自相矛盾
          （Allow-Origin: * 与 Allow-Credentials: true 不能同时生效），
          浏览器 canvas 取帧被判 tainted，toBlob 抛 SecurityError。
          改由后端解码后完全没有这个问题。
        """
        try:
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 0 or length > 64 * 1024:
                self._json(400, {'ok': False, 'error': 'invalid body size'})
                return
            raw = self.rfile.read(length)
            try:
                req = json.loads(raw.decode('utf-8'))
            except Exception as e:
                self._json(400, {'ok': False, 'error': 'bad json: %s' % e})
                return
    
            if video_edit is None:
                self._json(500, {'ok': False, 'error': 'video_edit module not found'})
                return
    
            inp = str(req.get('input') or '')
            t = float(req.get('time') or 0)
            ops = req.get('ops') or {}
    
            if not inp:
                self._json(400, {'ok': False, 'error': 'no input'})
                return
    
            out_dir = self.ensure_vedit_dir()
    
            # ---- 解析输入 ----
            #   三种形态：
            #     up_xxx               之前 /video-upload 上传的文件
            #     /video-file/xxx      代理自己输出的文件（拼接/编辑产物）
            #     http(s)://...         远端地址（ComfyUI 等）
            if inp.startswith('up_'):
                local = None
                for e2 in ('.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi'):
                    cand = os.path.join(out_dir, inp + e2)
                    if os.path.isfile(cand):
                        local = cand
                        break
                if not local:
                    self._json(400, {'ok': False, 'error': 'token not found: %s' % inp})
                    return
            elif inp.startswith('/video-file/'):
                # 代理产物：直接按文件名取本地路径，不必再走一次 HTTP
                from urllib.parse import unquote as _uq
                _name = _uq(inp[len('/video-file/'):])
                if not _name or '/' in _name or '\\' in _name or '..' in _name:
                    self._json(400, {'ok': False, 'error': 'bad filename'})
                    return
                local = os.path.join(out_dir, _name)
                if not os.path.isfile(local):
                    self._json(404, {'ok': False, 'error': 'file not found: %s' % _name})
                    return
            else:
                # 远端地址。前端可能传的是相对路径（如 /view?...），补全成 8188 的地址
                target_url = inp
                if inp.startswith('/'):
                    target_url = 'http://127.0.0.1:8188' + inp
                try:
                    local = self._download_to_temp(target_url, out_dir)
                except Exception as e:
                    self._json(400, {'ok': False, 'error': 'download failed: %s' % e})
                    return
    
            # ---- 截帧 ----
            t0 = time.time()
            result = video_edit.grab_frame(local, t, out_dir, apply_ops=ops)
    
            self._json(200, {
                'ok': True,
                'url': '/video-file/' + result['filename'],
                'width': result['width'],
                'height': result['height'],
                'time': result['time'],
                'elapsed': round(time.time() - t0, 2),
            })
        except Exception as e:
            import traceback
            traceback.print_exc()
            self._json(500, {'ok': False, 'error': str(e)})
    
    
    # ============================================================
    #  ComfyUI 官方插帧工作流
    # ------------------------------------------------------------
    #  为什么单独做一个接口、而不是像以前那样在 video_edit 里用 numpy 算：
    #    · ComfyUI 0.42+ 自带 FrameInterpolationModelLoader +
    #      FrameInterpolate 两个官方节点，配合 RIFE 质量远好于手工实现；
    #    · 用户已有可用的工作流 JSON（workflows/frame-interpolation.json），
    #      这里只做「数据连通」，不复制任何插帧算法。
    #
    #  流程：
    #    ① 用 /video-sequence 已有的能力把时间轴所有片段合成一个视频
    #       （只有一段时直接用它，不重复编码）；
    #    ② 把该视频放进 ComfyUI/input/，写入 LoadVideo 的 file；
    #    ③ 把倍率写进 PrimitiveInt，模型名写进 FrameInterpolationModelLoader；
    #    ④ 提交 /prompt，轮询 /history，取 SaveVideo 的产物；
    #    ⑤ 回传 URL，前端把它加进左侧素材区。
    #
    #  节点是【按 class_type 定位】而不是写死节点 ID：
    #    JSON 里节点编号可能被用户改动，按类型找更稳。
    # ============================================================

    WORKFLOW_FILE = 'frame-interpolation.json'

    def _wf_path(self):
        """工作流 JSON 的位置（项目目录下的 workflows/）。"""
        base = os.path.dirname(os.path.abspath(__file__))
        return os.path.join(base, 'workflows', self.WORKFLOW_FILE)

    def _comfy_input_dir(self):
        """ComfyUI 的 input 目录：LoadVideo 只能从这里选文件。"""
        cands = []
        # 1) 项目里记录的 ComfyUI 根目录
        base = os.path.dirname(os.path.abspath(__file__))
        for fn in ('comfy-root.txt', 'comfy-cache.txt'):
            try:
                with open(os.path.join(base, fn), 'r', encoding='utf-8') as f:
                    r = f.read().strip()
                if r:
                    cands.append(os.path.join(r, 'ComfyUI', 'input'))
                    cands.append(os.path.join(r, 'input'))
            except Exception:
                pass
        # 2) 常见安装位置
        cands.append(r'F:\ComfyUI_windows_portable\ComfyUI\input')
        cands.append(r'C:\ComfyUI_windows_portable\ComfyUI\input')
        for c in cands:
            if os.path.isdir(c):
                return c
        return None

    @staticmethod
    def _comfy_nodes(model_name):
        """把工作流里可配置的节点找出来（按 class_type）。"""
        ids = {}
        for nid, node in model_name.items():
            ct = node.get('class_type')
            if ct in ('LoadVideo', 'FrameInterpolationModelLoader',
                      'PrimitiveInt', 'SaveVideo', 'FrameInterpolate'):
                ids.setdefault(ct, []).append(nid)
        return ids

    def _comfy_models_dir(self):
        """ComfyUI/models/frame_interpolation 目录。"""
        inp = self._comfy_input_dir()          # …/ComfyUI/input
        if not inp:
            return None
        models = os.path.join(os.path.dirname(inp), 'models', 'frame_interpolation')
        return models if os.path.isdir(models) else None

    def _handle_interp_models(self):
        """GET /interp-models —— 列出可用的插帧模型。

        直接扫描 ComfyUI/models/frame_interpolation，
        与节点下拉框的数据源保持一致（节点也是从 folder_paths 取的）。
        """
        try:
            d = self._comfy_models_dir()
            if not d:
                self._json(200, {'ok': True, 'models': [], 'error': '目录不存在'})
                return
            exts = ('.safetensors', '.pth', '.pt', '.ckpt', '.bin')
            models = []
            for fn in sorted(os.listdir(d)):
                p = os.path.join(d, fn)
                if os.path.isfile(p) and fn.lower().endswith(exts):
                    models.append(fn)
            self._json(200, {'ok': True, 'models': models, 'dir': d})
        except Exception as e:
            self._json(500, {'ok': False, 'error': str(e)})

    def _handle_video_interp(self):
        """POST /video-interp

        职责刻意收窄：只做「ComfyUI 工作流」这一件事。
        时间轴拼接交给前端复用 /video-sequence（与导出同一条路径），
        这样片段语义（in/out/speed/fade…）只有一处实现，不会出现两边不一致。

        请求体：
          {
            "video":      "/video-file/xxx.mp4"，    // 已合成好的视频（时间轴结果）
            "multiplier": 2~8,
            "model":      "rife_v4.26.safetensors"
          }

        返回：
          { ok: true, url: "/view?filename=...&type=output", multiplier, elapsed }
        """
        t0 = time.time()
        try:
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 0 or length > 64 * 1024:
                self._json(400, {'ok': False, 'error': 'invalid body size'})
                return
            req = json.loads(self.rfile.read(length).decode('utf-8'))

            video_ref = str(req.get('video') or '').strip()
            if not video_ref:
                self._json(400, {'ok': False, 'error': 'no video'})
                return

            try:
                multiplier = int(req.get('multiplier') or 2)
            except Exception:
                multiplier = 2
            # FrameInterpolate 节点本身支持 2~16，按钮需求收窄到 2~8
            multiplier = max(2, min(8, multiplier))

            model_name = str(req.get('model') or '').strip()

            wf_path = self._wf_path()
            if not os.path.isfile(wf_path):
                self._json(500, {'ok': False, 'error': '工作流文件缺失: %s' % wf_path})
                return
            with open(wf_path, 'r', encoding='utf-8') as f:
                wf = json.load(f)

            ids = self._comfy_nodes(wf)
            for k in ('LoadVideo', 'FrameInterpolationModelLoader', 'PrimitiveInt', 'SaveVideo'):
                if not ids.get(k):
                    self._json(500, {'ok': False, 'error': '工作流缺少 %s 节点' % k})
                    return

            input_dir = self._comfy_input_dir()
            if not input_dir:
                self._json(500, {'ok': False, 'error': '找不到 ComfyUI/input 目录'})
                return

            out_dir = self.ensure_vedit_dir()
            src = self._resolve_local_input(video_ref, out_dir)
            if not src:
                self._json(400, {'ok': False, 'error': '找不到视频: %s' % video_ref})
                return

            # ---- 放进 ComfyUI/input/（LoadVideo 只能从这里选） ----
            up_name = 'interp_src_%s.mp4' % uuid.uuid4().hex[:10]
            dst = os.path.join(input_dir, up_name)
            try:
                import shutil
                shutil.copyfile(src, dst)
            except Exception as e:
                self._json(500, {'ok': False, 'error': '复制到 ComfyUI/input 失败: %s' % e})
                return

            # ---- 按 class_type 定位节点并改写参数 ----
            # 不写死节点 ID：JSON 里的编号用户可能改过
            wf[ids['LoadVideo'][0]]['inputs']['file'] = up_name
            wf[ids['PrimitiveInt'][0]]['inputs']['value'] = multiplier
            if model_name:
                wf[ids['FrameInterpolationModelLoader'][0]]['inputs']['model_name'] = model_name

            # SaveVideo 前缀唯一化，便于精确定位产物且不互相覆盖
            prefix = 'video/interp_' + uuid.uuid4().hex[:8]
            wf[ids['SaveVideo'][0]]['inputs']['filename_prefix'] = prefix

            result = self._run_comfy_prompt(wf, prefix, timeout=1800)
            if not result.get('ok'):
                self._json(500, {'ok': False, 'error': result.get('error')})
                return

            # ★ 把 ComfyUI 的产物转存到代理自己的输出目录
            # ------------------------------------------------------------
            # ComfyUI 的 /view 地址是 8188 端口，前端页面在 8080，
            # 直接给前端会造成跨端口取文件（且无法用于后续 vedit 处理）。
            # 转存到 ensure_vedit_dir() 后，就能用统一的 /video-file/ 地址访问，
            # 前端也能像普通素材一样把它加进素材区。
            stored = self._store_comfy_output(result['url'], out_dir)
            if not stored:
                self._json(500, {'ok': False, 'error': '取回 ComfyUI 产物失败'})
                return

            # 下载一帧元数据，回传 fps/时长，前端可直接用于素材卡片
            meta = {}
            try:
                if video_edit is not None:
                    meta = video_edit.probe(stored)
            except Exception:
                pass

            self._json(200, {
                'ok': True,
                'url': '/video-file/' + os.path.basename(stored),
                'multiplier': multiplier,
                'duration': meta.get('duration'),
                'fps': meta.get('fps'),
                'width': meta.get('width'),
                'height': meta.get('height'),
                'elapsed': round(time.time() - t0, 1),
            })
        except Exception as e:
            import traceback
            traceback.print_exc()
            self._json(500, {'ok': False, 'error': str(e)})

    def _resolve_local_input(self, inp, out_dir):
        """把前端传来的引用解析成本地文件路径。"""
        if not inp:
            return None
        if inp.startswith('up_'):
            for e2 in ('.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi'):
                cand = os.path.join(out_dir, inp + e2)
                if os.path.isfile(cand):
                    return cand
            return None
        if inp.startswith('/video-file/'):
            from urllib.parse import unquote as _uq
            name = _uq(inp[len('/video-file/'):])
            if not name or '/' in name or '\\' in name or '..' in name:
                return None
            cand = os.path.join(out_dir, name)
            return cand if os.path.isfile(cand) else None
        try:
            target = inp if not inp.startswith('/') else 'http://127.0.0.1:8188' + inp
            return self._download_to_temp(target, out_dir)
        except Exception:
            return None

    # ---- ComfyUI 执行辅助 ----

    def _comfy_req(self, method, path, body=None, timeout=30):
        """向本地 ComfyUI 发一个请求，返回解析后的 JSON。"""
        conn = http.client.HTTPConnection('127.0.0.1', globals().get('COMFY_PORT', 8188), timeout=timeout)
        try:
            payload = json.dumps(body).encode('utf-8') if body is not None else None
            headers = {'Content-Type': 'application/json'} if payload else {}
            conn.request(method, path, body=payload, headers=headers)
            resp = conn.getresponse()
            data = resp.read()
            code = resp.status
        finally:
            try:
                conn.close()
            except Exception:
                pass
        try:
            return code, json.loads(data.decode('utf-8'))
        except Exception:
            return code, {'raw': data[:400].decode('utf-8', 'replace')}

    def _run_comfy_prompt(self, wf, prefix, timeout=1800):
        """提交工作流并等待完成，返回产物 URL。"""
        import random
        client_id = uuid.uuid4().hex

        code, resp = self._comfy_req('POST', '/prompt', {
            'prompt': wf,
            'client_id': client_id,
        })
        if code != 200:
            err = resp.get('error') if isinstance(resp, dict) else resp
            # ComfyUI 校验失败时把 details 也带出来，便于定位是哪个参数不对
            detail = ''
            if isinstance(resp, dict) and resp.get('node_errors'):
                try:
                    detail = '；' + json.dumps(resp['node_errors'], ensure_ascii=False)[:300]
                except Exception:
                    pass
            return {'ok': False, 'error': 'ComfyUI 拒绝了工作流: %s%s' % (err, detail)}

        pid = resp.get('prompt_id')
        if not pid:
            return {'ok': False, 'error': '没有拿到 prompt_id'}

        deadline = time.time() + timeout
        delay = 1.0
        while time.time() < deadline:
            code, hist = self._comfy_req('GET', '/history/' + pid)
            item = None
            if code == 200 and isinstance(hist, dict):
                item = hist.get(pid)
            if item:
                status = item.get('status') or {}
                if status.get('status_str') == 'error':
                    msgs = status.get('messages') or []
                    return {'ok': False, 'error': 'ComfyUI 执行出错: %s' %
                            json.dumps(msgs[-2:], ensure_ascii=False)[:300]}
                if status.get('completed') or item.get('outputs'):
                    url = self._pick_output_url(item.get('outputs') or {})
                    if url:
                        return {'ok': True, 'url': url}
                    return {'ok': False, 'error': '工作流没有产出视频'}
            time.sleep(delay)
            delay = min(3.0, delay * 1.2)
        return {'ok': False, 'error': '等待 ComfyUI 超时'}

    def _store_comfy_output(self, view_url, out_dir):
        """把 ComfyUI 的 /view?filename=… 产物下载到本地输出目录。

        返回本地文件路径；失败返回 None。
        """
        try:
            target = view_url
            if target.startswith('/'):
                target = 'http://127.0.0.1:%d%s' % (globals().get('COMFY_PORT', 8188), target)
            data = _fetch_remote(target)
            if not data:
                return None
            # 保留原扩展名，代理的 /video-file/ 会按扩展名给 MIME
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(view_url).query)
            fn = (qs.get('filename') or ['interp.mp4'])[0]
            ext = os.path.splitext(fn)[1].lower() or '.mp4'
            if ext not in ('.mp4', '.webm', '.mkv', '.mov', '.m4v'):
                ext = '.mp4'
            name = 'interp_%s%s' % (uuid.uuid4().hex[:10], ext)
            path = os.path.join(out_dir, name)
            with open(path, 'wb') as f:
                f.write(data)
            return path
        except Exception:
            import traceback
            traceback.print_exc()
            return None

    def _pick_output_url(self, outputs):
        """从工作流 outputs 里挑出真正的产物（SaveVideo 的结果）。

        ★ 这里有个容易踩的坑：
          实测 outputs 里除了 SaveVideo 的产物，还会有 LoadVideo 的
          「预览回显」，形如 {type: "input", filename: ...}。
          如果按节点顺序取第一个，会拿到输入视频本身 ——
          插帧看起来「成功」了，实际拿回的是原片。
          所以只认 type == 'output'。
        """
        candidates = []
        for nid, node_out in (outputs or {}).items():
            if not isinstance(node_out, dict):
                continue
            for key in ('videos', 'images', 'gifs', 'video'):
                arr = node_out.get(key)
                if not isinstance(arr, list):
                    continue
                for f in arr:
                    if not isinstance(f, dict):
                        continue
                    if not f.get('filename'):
                        continue
                    if (f.get('type') or '') != 'output':
                        continue      # 跳过 input 回显
                    candidates.append(f)

        if not candidates:
            return None

        # 多个产物时优先视频扩展名
        def _score(f):
            fn = (f.get('filename') or '').lower()
            return 0 if fn.endswith(('.mp4', '.webm', '.mkv', '.mov', '.m4v')) else 1

        candidates.sort(key=_score)
        f = candidates[0]
        q = urllib.parse.urlencode({
            'filename': f.get('filename'),
            'subfolder': f.get('subfolder') or '',
            'type': 'output',
        })
        return '/view?' + q

        """POST /video-edit
        请求体 JSON：
          {
            "inputs":   ["http://127.0.0.1:8188/view?filename=xxx.mp4&type=output"],
            "ops":      { ...见 video_edit.process_video... },
            "mode":     "edit" | "concat"        （默认 edit；多输入时为 concat）
          }
        返回 JSON：
          { "ok": true, "url": "/video-file/xxx.mp4", "width":..., "duration":..., ... }
        """
        try:
            length = int(self.headers.get('Content-Length') or 0)
            if length <= 0 or length > 64 * 1024:
                self._json(400, {'ok': False, 'error': 'invalid body size'})
                return
            raw = self.rfile.read(length)
            try:
                req = json.loads(raw.decode('utf-8'))
            except Exception as e:
                self._json(400, {'ok': False, 'error': 'bad json: %s' % e})
                return

            if video_edit is None:
                self._json(500, {'ok': False, 'error': 'video_edit module not found'})
                return

            inputs = req.get('inputs') or []
            ops = req.get('ops') or {}
            mode = req.get('mode') or ('concat' if len(inputs) > 1 else 'edit')

            if not inputs:
                self._json(400, {'ok': False, 'error': 'no inputs'})
                return

            # ---- 解析输入 ----
            #   · http(s)://...  → 下载到临时文件
            #   · up_xxx          → 之前 /video-upload 上传的文件，直接用
            out_dir = self.ensure_vedit_dir()
            local_paths = []
            for u in inputs[:12]:          # 上限 12 段，防止滥用
                u = str(u)
                try:
                    if u.startswith("up_"):
                        # 上传的 token：在输出目录里找匹配文件
                        found = None
                        for e2 in (".mp4", ".webm", ".mkv", ".mov", ".m4v", ".avi"):
                            cand = os.path.join(out_dir, u + e2)
                            if os.path.isfile(cand):
                                found = cand
                                break
                        if not found:
                            raise ValueError("token not found: %s" % u)
                        local_paths.append(found)
                    else:
                        local_paths.append(self._download_to_temp(u, out_dir))
                except Exception as e1:
                    self._json(400, {"ok": False, "error": "input failed: %s" % e1})
                    return

            # ---- 执行 ----
            t0 = time.time()
            if mode == 'concat' or len(local_paths) > 1:
                result = video_edit.process_concat(local_paths, ops, out_dir)
            else:
                result = video_edit.process_video(local_paths[0], ops, out_dir)

            # ---- 抽帧模式：返回图片列表 ----
            if result.get('frames') and isinstance(result.get('frames'), list):
                self._json(200, {
                    'ok': True,
                    'mode': 'frames',
                    'frames': ['/video-file/' + f for f in result['frames']],
                    'count': result.get('count', len(result['frames'])),
                    'elapsed': round(time.time() - t0, 2)
                })
                return

            # ---- 视频结果 ----
            payload = {'ok': True}
            payload.update(result)
            payload.pop('path', None)
            payload['url'] = '/video-file/' + result.get('filename', '')
            payload['elapsed'] = round(time.time() - t0, 2)
            self._json(200, payload)

        except Exception as e:
            import traceback
            traceback.print_exc()
            self._json(500, {'ok': False, 'error': str(e)})

    def _download_to_temp(self, url, out_dir):
        """把远端视频下载到本地临时文件，返回路径。"""
        import hashlib
        pu = urllib.parse.urlparse(url)
        if pu.scheme not in ('http', 'https') or pu.hostname not in ALLOWED_HOSTS:
            raise ValueError('host not allowed')
        data = _fetch_remote(url)
        if not data:
            raise ValueError('empty response')
        ext = '.mp4'
        low = url.lower()
        for e in ('.mp4', '.webm', '.mkv', '.mov', '.m4v'):
            if (e + '&') in low or e in low:
                ext = e
                break
        name = hashlib.md5(url.encode('utf-8')).hexdigest()[:16] + ext
        path = os.path.join(out_dir, 'in_' + name)
        with open(path, 'wb') as f:
            f.write(data)
        return path

    def _serve_video_file(self, name):
        """提供视频编辑产物下载。限制在输出目录内，防路径穿越。

        ★ 必须支持 Range 请求
          ------------------------------------------------------------
          视频 <video> 元素的 seek 依赖 HTTP Range：
          浏览器会请求指定字节区间来定位到对应时间点。
          如果服务端忽略 Range、一律返回 200 + 整个文件，
          浏览器的媒体栈就无法做区间定位 ——
          currentTime 写得进去，但画面永远停在第一帧。

          这正是「插帧/应用后拖动播放头，画面卡住不动」的原因：
          源片走的是 blob: 地址（本地对象 URL，天然可 seek），
          而插帧结果是 /video-file/ 提供的，之前不支持 Range。
        """
        from urllib.parse import unquote
        name = unquote(name or '')
        if not name or '/' in name or '\\' in name or '..' in name:
            self._fail(400, 'bad name')
            return
        out_dir = self.ensure_vedit_dir()
        path = os.path.join(out_dir, name)
        if not os.path.isfile(path):
            self._fail(404, 'not found')
            return
        ext = os.path.splitext(name)[1].lower()
        mime = {
            '.mp4': 'video/mp4',
            '.webm': 'video/webm',
            '.mkv': 'video/x-matroska',
            '.mov': 'video/quicktime',
            '.m4v': 'video/mp4',
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.webp': 'image/webp',
        }.get(ext, 'application/octet-stream')

        try:
            total = os.path.getsize(path)
        except Exception as e:
            self._fail(500, 'stat failed: %s' % e)
            return

        # ---- 解析 Range: bytes=start-end ----
        range_header = self.headers.get('Range')
        start, end = 0, total - 1
        partial = False
        if range_header and range_header.startswith('bytes='):
            spec = range_header[len('bytes='):].split(',')[0].strip()
            try:
                if spec.startswith('-'):
                    # bytes=-N 表示最后 N 字节
                    n = int(spec[1:])
                    if n > 0:
                        start = max(0, total - n)
                        partial = True
                else:
                    a, _, b = spec.partition('-')
                    start = int(a) if a else 0
                    end = int(b) if b else total - 1
                    partial = True
            except Exception:
                partial = False

        if not partial:
            start, end = 0, total - 1
        # 夹紧到合法区间
        if start < 0:
            start = 0
        if end >= total:
            end = total - 1
        if start > end or total == 0:
            self.send_response(416)
            self._cors()
            self.send_header('Content-Range', 'bytes */%d' % total)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return

        length = end - start + 1

        try:
            if partial:
                self.send_response(206)          # Partial Content
                self._cors()
                self.send_header('Content-Type', mime)
                self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, end, total))
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(length))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                with open(path, 'rb') as f:
                    f.seek(start)
                    remaining = length
                    while remaining > 0:
                        chunk = f.read(min(256 * 1024, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
            else:
                self.send_response(200)
                self._cors()
                self.send_header('Content-Type', mime)
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(length))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                with open(path, 'rb') as f:
                    while True:
                        chunk = f.read(256 * 1024)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass


    def do_POST(self):
        """POST /video-edit —— 应用视频编辑操作"""
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == '/video-upload':
            self._handle_video_upload()
            return
        if parsed.path == '/video-sequence':
            self._handle_video_sequence()
            return
        if parsed.path == '/video-frame':
            self._handle_video_frame()
            return
        if parsed.path == '/video-proxy':
            self._handle_video_proxy()
            return

        # ★ ComfyUI 官方插帧工作流（数据连通，不含算法）
        if parsed.path == '/video-interp':
            self._handle_video_interp()
            return
        
        

        if parsed.path == '/video-edit':
            self._handle_video_edit()
            return

        # ★ 云端模型代理（OpenAI 兼容）
        if parsed.path == '/cloud/chat':
            self._handle_cloud()
            return
        if parsed.path == '/cloud/config':
            self._handle_cloud_config_save()
            return
        self._fail(404, 'not found')


    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)

        # ★ 视频编辑产物下载：/video-file/<文件名>
        #    只允许读取临时输出目录内的文件，防止路径穿越。
        if parsed.path.startswith('/video-file/'):
            self._serve_video_file(parsed.path[len('/video-file/'):])
            return

        if parsed.path == '/launch-comfyui':
            self._handle_launch()
            return

        # ★ 插帧模型列表（扫 ComfyUI/models/frame_interpolation）
        if parsed.path == '/interp-models':
            self._handle_interp_models()
            return

        if parsed.path == '/health':
            body = b'ok'
            self.send_response(200)
            self._cors()
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        # ★ 云端提供方配置（只返回是否已配置 / 掩码后的 key，不返回明文）
        if parsed.path == '/cloud/config':
            self._json(200, {'ok': True, 'providers': self._cloud_models_public()})
            return

        if parsed.path != '/thumb':
            self._fail(404, 'not found')
            return

        qs = urllib.parse.parse_qs(parsed.query)
        target = (qs.get('url') or [''])[0]
        if not target:
            self._fail(400, 'missing url')
            return

        try:
            max_edge = int((qs.get('max') or [MAX_EDGE_DEFAULT])[0])
        except ValueError:
            max_edge = MAX_EDGE_DEFAULT
        max_edge = max(64, min(MAX_EDGE_LIMIT, max_edge))

        tu = urllib.parse.urlparse(target)
        if tu.scheme not in ('http', 'https') or tu.hostname not in ALLOWED_HOSTS:
            self._fail(403, 'host not allowed')
            return

        # ★ 下载 + 解码 + 缩放 + 编码整段加锁，完全串行化。
        #   实测：并发下载时 Pillow 偶发报「broken data stream」，
        #   即使 fetch 返回的字节长度、PNG 头、IEND 尾部都校验通过，
        #   Image.open().load() 仍会失败；而同一份数据在锁内解码 6/6 全部成功。
        #   说明 Pillow 与 http.client 的组合在多线程下不安全。
        #   大图缩放本就只需几十毫秒，串行处理完全可以接受，
        #   换来的是 100% 的可靠性。
        try:
            with _PIL_LOCK:
                raw = _fetch_remote(target)
                # ★ 视频直接透传：Pillow 无法解码 mp4/webm/mkv，缩略交给前端抓首帧
                #   按 target 的扩展名判断（/view?filename=xxx.mp4 这类查询串里带扩展名）。
                #   视频不做缩放：<video> 会按容器尺寸自行渲染，缩放反而浪费带宽和时间。
                _lower = (target or '').lower()
                _is_video = any(_lower.split('?')[0].endswith(ext) or
                                (ext + '&') in _lower or
                                ('%2e' + ext[1:]) in _lower
                                for ext in ('.mp4', '.webm', '.mkv', '.mov', '.m4v'))
                if _is_video:
                    _mime = 'video/mp4'
                    if '.webm' in _lower:
                        _mime = 'video/webm'
                    elif '.mkv' in _lower:
                        _mime = 'video/x-matroska'
                    elif '.mov' in _lower:
                        _mime = 'video/quicktime'
                    self.send_response(200)
                    self._cors()
                    self.send_header('Content-Type', _mime)
                    self.send_header('Content-Length', str(len(raw)))
                    self.send_header('Cache-Control', 'no-store')
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                img = Image.open(io.BytesIO(raw))
                img.load()
                # 保留透明通道，统一转 RGBA 处理
                if img.mode not in ('RGB', 'RGBA'):
                    img = img.convert('RGBA')
                w, h = img.size
                long_edge = max(w, h)
                if long_edge > max_edge:
                    scale = max_edge / float(long_edge)
                    nw = max(1, int(round(w * scale)))
                    nh = max(1, int(round(h * scale)))
                    # LANCZOS 保证缩小质量
                    img = img.resize((nw, nh), Image.LANCZOS)
                buf = io.BytesIO()
                img.save(buf, format='PNG', optimize=True)
                data = buf.getvalue()
        except Exception as e:
            self._fail(500, 'thumb failed: %s' % e)
            return

        self.send_response(200)
        self._cors()
        self.send_header('Content-Type', 'image/png')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def _json(self, code, obj):
        import json as _json
        body = _json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self._cors()
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _handle_launch(self):
        """启动 ComfyUI。

        安全要点（缺一不可）：
          · 校验 Origin，只允许本工具页面调用
          · 启动目录必须来自白名单（记忆目录 / 自动发现结果），
            绝不接受请求里传来的任意路径
          · 只启动根目录下固定名字的启动脚本
        """
        # ---- 1) Origin 校验 ----
        origin = self.headers.get('Origin', '')
        referer = self.headers.get('Referer', '')
        allowed = False
        for o in ALLOWED_ORIGINS:
            if origin == o:
                allowed = True
                break
            if referer.startswith(o + '/'):
                allowed = True
                break
        if not allowed:
            self._json(403, {
                'ok': False,
                'error': 'origin not allowed',
                'hint': 'Only the local tool page may call this endpoint.'
            })
            return

        # ---- 2) 已在运行则直接返回 ----
        if _port_open(COMFY_PORT):
            self._json(200, {'ok': True, 'already_running': True})
            return

        # ---- 3) 选择要启动的目录（只从白名单里挑）----
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        want = (qs.get('root') or [''])[0].strip()

        root = ''
        if want:
            # 请求可以指定，但必须真的存在于已发现列表中
            candidates = _discover_comfy_roots()
            for c in candidates:
                if os.path.normcase(os.path.abspath(c)) == os.path.normcase(os.path.abspath(want)):
                    root = c
                    break
            if not root:
                self._json(403, {
                    'ok': False,
                    'error': 'root not allowed',
                    'hint': 'The path must be one of the discovered ComfyUI installs.'
                })
                return
        else:
            # 优先用上次用过的，其次用唯一发现的，多个则报错让页面选
            root = _recall_root()
            if not root:
                candidates = _discover_comfy_roots()
                if len(candidates) == 1:
                    root = candidates[0]
                elif len(candidates) > 1:
                    self._json(409, {
                        'ok': False,
                        'error': 'multiple installs',
                        'candidates': candidates,
                        'hint': 'Call again with &root=<one of candidates>.'
                    })
                    return
                else:
                    self._json(404, {
                        'ok': False,
                        'error': 'comfyui not found',
                        'hint': 'Set COMFYUI_BASE manually or start ComfyUI yourself.'
                    })
                    return

        # ---- 4) 启动（同一时刻只允许一个流程）----
        with _LAUNCH_LOCK:
            already = _launch_state['running']
            if not already:
                _launch_state['running'] = True
                _launch_state['last_error'] = ''
                t = threading.Thread(target=_launch_comfyui_blocking, args=(root,), daemon=True)
                t.start()

        if already:
            self._json(202, {'ok': True, 'starting': True, 'root': root})
            return

        # 等待就绪（有上限，避免请求长时间挂住）
        waited = 0
        while waited < COMFY_READY_TIMEOUT:
            if _port_open(COMFY_PORT):
                self._json(200, {'ok': True, 'root': root, 'waited': waited})
                return
            if not _launch_state['running'] and _launch_state['last_error']:
                self._json(500, {'ok': False, 'error': _launch_state['last_error'], 'root': root})
                return
            time.sleep(1.0)
            waited += 1

        self._json(504, {'ok': False, 'error': 'timeout', 'root': root})

    def _fail(self, code, msg):
        body = msg.encode('utf-8', 'replace')
        self.send_response(code)
        self._cors()
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    port = 8189
    if len(sys.argv) > 1:
        try:
            port = int(sys.argv[1])
        except ValueError:
            pass

    # ★ 必须用 ThreadingHTTPServer：
    #   单线程的 HTTPServer 会把并发请求【串行】处理。
    #   实测 4 个并发请求耗时 0.5s / 6s / 12s / 17s 线性累加，
    #   导致浏览器端第 2 个以后的请求全部超时（"代理取图失败"）。
    server = ThreadingHTTPServer(('127.0.0.1', port), ThumbHandler)
    server.daemon_threads = True
    print('')
    print('  ==========================================')
    print('   Thumbnail Proxy  (local)')
    print('  ==========================================')
    print('')
    print('   Listening: http://127.0.0.1:%d/' % port)
    print('   Example  : http://127.0.0.1:%d/thumb?url=...&max=1024' % port)
    print('')
    print('   Press Ctrl+C to stop.')
    print('')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('   stopped.')


if __name__ == '__main__':
    main()
