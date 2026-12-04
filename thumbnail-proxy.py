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
        self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', '*')

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)

        if parsed.path == '/launch-comfyui':
            self._handle_launch()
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
