"""基于本机 Antigravity CLI (`agy`) 双向常驻流的驱动实现。

特点：
- 自动复用本机 Antigravity 个人账号凭据库（无需单独购买 Gemini API Key）
- heavy 车道使用单进程常驻 `--input-format stream-json --output-format stream-json`，
  支持 `conversation_id` 断点续连、KV Cache 复用与实时事件推送
- light 车道使用独立常驻 flash/carbon 进程（无写/终端/MCP 权限 + 定期自动轮转防串味），
  带 `json_schema` 校验与单发 `--json-schema` 兜底
- heavy 与 light 各自独立加锁，互不阻塞；支持随时取消并清理整棵子进程树
"""

from __future__ import annotations

import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
from urllib.parse import urlsplit

from .base import EngineDriver, EventSink, GenerateResult, TurnResult, UsageStats


DEFAULT_HEAVY_MODEL = "gemini-4-neon-high"
DEFAULT_LIGHT_MODEL = "gemini-4-carbon-low"
DEFAULT_LIGHT_ROTATE_TURNS = 15
DEFAULT_LIGHT_ROTATE_TOKENS = 50_000
DEFAULT_TRANSIENT_CLEAN_BATCH = 32
DEFAULT_TRANSIENT_CLEAN_TIMEOUT_SEC = 10.0
CLOSE_TRANSIENT_CLEAN_TIMEOUT_SEC = 1.2
MAX_TRACKED_TRANSIENT_CIDS = 256

# 明确屏蔽与 L.i.N.R.E 宿主 MCP 冲突的全局服务与全局外壳规则/插件
_ISOLATED_DENY_MCPS: tuple[str, ...] = (
    "mcp(linre-bridge/*)",
    "mcp(linre-memewiki/*)",
    "mcp(linre-stickers/*)",
    "mcp(linre-ambient/*)",
    "mcp(linre-presence/*)",
    "mcp(linre-onebot/*)",
)
_ISOLATED_EXCLUDED_RULES: tuple[str, ...] = (
    "linre.md",
    "linre",
    "AGENTS.md",
    "GEMINI.md",
)
_ISOLATED_EXCLUDED_PLUGINS: tuple[str, ...] = (
    "linre",
    "linre-bridge",
    "linre-qq-listener",
    "agy-powertools",
    "obsidian-prism",
)

# 传给派生 agy 子进程的最小环境变量白名单（严禁透传 ANTIGRAVITY_*/AGY_*/GEMINI_*/GOOGLE_*/IRMIA_*/ONEBOT_* 等凭据）
_SAFE_ENV_EXACT: frozenset[str] = frozenset({
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "USERPROFILE",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "APPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "USERNAME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "PYTHONUTF8",
    "PYTHONIOENCODING",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NUMBER_OF_PROCESSORS",
    "OS",
    "PROCESSOR_ARCHITECTURE",
})
# 仅放行非凭据本地化与标准目录前缀；彻底移除 ANTIGRAVITY_/AGY_/GEMINI_/GOOGLE_ 宽泛前缀
_SAFE_ENV_PREFIXES: tuple[str, ...] = (
    "LC_",
    "XDG_",
)
_BLOCKED_ENV_PREFIXES: tuple[str, ...] = (
    "ANTIGRAVITY_",
    "AGY_",
    "GEMINI_",
    "GOOGLE_",
    "IRMIA_",
    "LINRE_",
    "ONEBOT_",
    "QQ_",
    "LMM_",
    "ROTA_",
    "SRUN_",
    "OPENAI_",
    "ANTHROPIC_",
    "DEEPSEEK_",
    "WEBHOOK_",
)
_SENSITIVE_ENV_KEYWORDS: tuple[str, ...] = (
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
    "API_KEY",
    "APIKEY",
    "PRIVATE_KEY",
    "COOKIE",
)
_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "::1", "localhost"})
# 严格对话 ID 白名单：仅允许字母/数字开头，后接 [A-Za-z0-9_-]（1..128 字符），防 CLI 选项注入（如 --all）
_SAFE_CONVERSATION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")

_JSON_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*\n?(.*?)\n?\s*```\s*$", re.DOTALL | re.IGNORECASE)
_UNREAD_IMAGE_HINT_RE = re.compile(r"未附原图|原图未传入|文本车道|无法查看图片|看不到图|没有传入图片|未提供图片")


def _used_read_file_successfully(tool_events: Any) -> bool:
    if not isinstance(tool_events, list):
        return False
    for ev in tool_events:
        if not isinstance(ev, dict):
            continue
        name = str(ev.get("toolName") or "").lower()
        if "read_file" in name and not ev.get("error"):
            return True
    return False


def _log_stderr(msg: str) -> None:
    try:
        sys.stderr.write(f"[linre-agy-engine] {msg}\n")
        sys.stderr.flush()
    except Exception:
        pass


def _kill_process_tree(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    try:
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.close()
    except Exception:
        pass
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            return
        except Exception:
            pass
    try:
        proc.terminate()
        proc.wait(timeout=3)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _resolve_agy_binary(configured: str | None) -> str:
    candidates: list[str] = []
    if configured and configured.strip():
        candidates.append(configured.strip())
    which = shutil.which("agy")
    if which:
        candidates.append(which)
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        candidates.append(str(Path(local_app) / "agy" / "bin" / "agy.exe"))
    home = Path.home()
    candidates.append(str(home / ".local" / "bin" / ("agy.exe" if os.name == "nt" else "agy")))

    for cand in candidates:
        p = Path(cand)
        if p.is_file():
            return str(p)
    raise FileNotFoundError(
        "未找到 agy CLI 可执行文件。请先运行官方安装脚本："
        "irm https://antigravity.google/cli/install.ps1 | iex，"
        "或在 config.json 的 engine.agy.binaryPath 中指定 agy.exe 绝对路径。"
    )


def _build_sanitized_env(base: dict[str, str] | None = None) -> dict[str, str]:
    """构造最小安全环境变量字典，防止将宿主业务密钥及 ANTIGRAVITY_*/GEMINI_* 凭据透传给派生 agy 子进程。"""
    source = os.environ if base is None else base
    clean: dict[str, str] = {}
    for key, value in source.items():
        upper = key.upper()
        if any(upper.startswith(p) for p in _BLOCKED_ENV_PREFIXES):
            continue
        if any(kw in upper for kw in _SENSITIVE_ENV_KEYWORDS):
            continue
        if upper in _SAFE_ENV_EXACT or any(upper.startswith(p) for p in _SAFE_ENV_PREFIXES):
            clean[key] = value
    clean.setdefault("PYTHONUTF8", "1")
    return clean


def _is_valid_conversation_id(cid: str | None) -> bool:
    """严格校验对话 ID 格式，阻断以 '-' 开头的 CLI 选项注入与空白/路径字符。"""
    if not isinstance(cid, str):
        return False
    return bool(_SAFE_CONVERSATION_ID_RE.fullmatch(cid.strip()))


def _is_strict_loopback_host(hostname: str | None) -> bool:
    """严格校验主机名属于本机回环地址（127.0.0.1 / ::1 / localhost），防止明文 Token 外泄。"""
    if not isinstance(hostname, str):
        return False
    host = hostname.strip().lower()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    if host in _LOOPBACK_HOSTS:
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return ip in (ipaddress.IPv4Address("127.0.0.1"), ipaddress.IPv6Address("::1"))


def _is_valid_proxy_host_header(host_header: str | None, expected_port: int) -> bool:
    """校验入站 HTTP Host 头严格属于 loopback 且端口匹配监听端口，阻断 DNS Rebinding。"""
    if not isinstance(host_header, str):
        return False
    raw = host_header.strip()
    if not raw or any(ch in raw for ch in (" ", "\t", "\r", "\n", "/", "\\", "@", "\x00")):
        return False
    if raw.startswith("["):
        close_idx = raw.find("]")
        if close_idx <= 1:
            return False
        hostname = raw[1:close_idx].lower()
        rest = raw[close_idx + 1 :]
        if rest == "":
            port = 80
        elif rest.startswith(":"):
            port_str = rest[1:]
            if not (port_str.isascii() and port_str.isdigit()):
                return False
            port = int(port_str)
        else:
            return False
    else:
        colon_idx = raw.find(":")
        if colon_idx != -1:
            if raw.find(":", colon_idx + 1) != -1:
                return False
            hostname = raw[:colon_idx].lower()
            port_str = raw[colon_idx + 1 :]
            if not (port_str.isascii() and port_str.isdigit()):
                return False
            port = int(port_str)
        else:
            hostname = raw.lower()
            port = 80
    if not (1 <= port <= 65535):
        return False
    if expected_port > 0 and port != expected_port:
        return False
    return _is_strict_loopback_host(hostname)


def _find_parent_git_root(path: Path) -> Path | None:
    cur = path.resolve()
    while True:
        if (cur / ".git").exists():
            return cur
        if cur.parent == cur:
            return None
        cur = cur.parent


def _atomic_write_json(path: Path, payload: dict[str, Any], *, restricted: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}.{time.time_ns()}")
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        if restricted and os.name != "nt":
            try:
                os.chmod(tmp, 0o600)
            except Exception:
                pass
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except Exception:
                pass


class _LoopbackMcpAuthProxy:
    """进程内短命 Loopback HTTP 代理：内存注入 Bearer Token，彻底禁止凭据明文落盘。

    原理：
    - 监听 `127.0.0.1:0` 随机端口，`.agents/mcp_config.json` 仅记录代理 URL（不含任何 Token/Authorization 头）；
    - 仅允许本机 loopback 上游（`127.0.0.1`/`::1`/`localhost` `http:`），入站强检 `127.0.0.1`/`::1` 来源、loopback `Host` 端口头与禁 `Origin`（返回 403）；
    - 透明转发 `POST` / `GET`（含 SSE 流式） / `DELETE` 到宿主 `AgyHostMcpBridge`，在内存中附加
      `Authorization: Bearer <token>`；
    - 进程退出或崩溃时代理端口随之关闭，即便磁盘残留配置文件也不含凭据且端口立即失效。
    """

    def __init__(self, target_url: str, bearer_token: str) -> None:
        parsed = urlsplit(target_url)
        if parsed.scheme != "http":
            raise ValueError(f"仅支持 http 协议的本机 loopback MCP 上游地址: {target_url}")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError(f"本机 loopback MCP 上游地址不允许包含用户信息: {target_url}")
        if not _is_strict_loopback_host(parsed.hostname):
            raise ValueError(f"仅允许本机 loopback 上游主机 (127.0.0.1 / ::1 / localhost): {target_url}")
        try:
            upstream_port = parsed.port or 80
        except ValueError as exc:
            raise ValueError(f"MCP 上游端口非法: {target_url}") from exc
        if not (1 <= upstream_port <= 65535):
            raise ValueError(f"MCP 上游端口越界: {target_url}")
        self._upstream_scheme = parsed.scheme
        self._upstream_host = (parsed.hostname or "").strip().lower()
        self._upstream_port = upstream_port
        self._upstream_path = parsed.path or "/mcp"
        if parsed.query:
            self._upstream_path = f"{self._upstream_path}?{parsed.query}"
        self._bearer_token = bearer_token
        self._stop_event = threading.Event()
        self._active_conns_lock = threading.Lock()
        self._active_conns: set[http.client.HTTPConnection] = set()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._port: int = 0

    def _register_conn(self, conn: http.client.HTTPConnection) -> None:
        with self._active_conns_lock:
            self._active_conns.add(conn)

    def _unregister_conn(self, conn: http.client.HTTPConnection) -> None:
        with self._active_conns_lock:
            self._active_conns.discard(conn)

    def _close_active_conns(self) -> None:
        with self._active_conns_lock:
            conns = list(self._active_conns)
            self._active_conns.clear()
        for conn in conns:
            try:
                sock = getattr(conn, "sock", None)
                if sock is not None:
                    try:
                        sock.shutdown(2)  # SHUT_RDWR
                    except Exception:
                        pass
                conn.close()
            except Exception:
                pass

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._port}/mcp"

    def start(self) -> str:
        proxy = self

        class _ProxyHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _read_chunked_body(self, max_bytes: int) -> tuple[int, bytes]:
                chunks: list[bytes] = []
                total = 0
                while True:
                    size_line = self.rfile.readline(65536)
                    if not size_line:
                        return 400, b'{"error":"Malformed chunked body: unexpected EOF"}'
                    size_token = size_line.split(b";", 1)[0].strip()
                    try:
                        chunk_size = int(size_token, 16)
                    except ValueError:
                        return 400, b'{"error":"Malformed chunked size"}'
                    if chunk_size < 0:
                        return 400, b'{"error":"Negative chunked size"}'
                    if chunk_size == 0:
                        # 消耗可选 trailer headers 直至空行
                        while True:
                            trailer = self.rfile.readline(65536)
                            if not trailer or trailer in (b"\r\n", b"\n"):
                                break
                        return 200, b"".join(chunks)
                    if total + chunk_size > max_bytes:
                        return 413, b'{"error":"Payload Too Large"}'
                    data = self.rfile.read(chunk_size)
                    if len(data) != chunk_size:
                        return 400, b'{"error":"Truncated chunked payload"}'
                    crlf = self.rfile.read(2)
                    if crlf not in (b"\r\n", b"\n"):
                        return 400, b'{"error":"Missing chunk CRLF"}'
                    chunks.append(data)
                    total += chunk_size

            def _forward(self, method: str) -> None:
                client_ip = self.client_address[0] if self.client_address else ""
                if client_ip not in ("127.0.0.1", "::1"):
                    _log_stderr(f"[agy-mcp-proxy] reject 403 {method} {self.path}: non-loopback client={client_ip}")
                    self._send_simple(403, b'{"error":"Forbidden: loopback only"}')
                    return
                if not _is_valid_proxy_host_header(self.headers.get("Host"), proxy._port):
                    _log_stderr(f"[agy-mcp-proxy] reject 403 {method} {self.path}: invalid Host={self.headers.get('Host')!r}")
                    self._send_simple(403, b'{"error":"Forbidden: invalid Host header"}')
                    return
                if self.headers.get("Origin") is not None:
                    _log_stderr(f"[agy-mcp-proxy] reject 403 {method} {self.path}: cross-origin rejected")
                    self._send_simple(403, b'{"error":"Forbidden: cross-origin requests are not allowed"}')
                    return
                req_path = self.path.split("?", 1)[0]
                if req_path not in ("/mcp", "/mcp/"):
                    _log_stderr(f"[agy-mcp-proxy] reject 404 {method} {self.path}: unknown path")
                    self._send_simple(404, b'{"error":"Not Found"}')
                    return
                if proxy._upstream_scheme != "http" or not _is_strict_loopback_host(proxy._upstream_host):
                    _log_stderr(f"[agy-mcp-proxy] reject 403 {method} {self.path}: invalid upstream")
                    self._send_simple(403, b'{"error":"Forbidden: upstream must be loopback http"}')
                    return

                body = b""
                if method == "POST":
                    te = (self.headers.get("Transfer-Encoding") or "").lower()
                    if "chunked" in te:
                        status_code, chunked_or_err = self._read_chunked_body(16 * 1024 * 1024)
                        if status_code != 200:
                            _log_stderr(f"[agy-mcp-proxy] reject {status_code} {method} {self.path}: chunked decode failed")
                            self._send_simple(status_code, chunked_or_err)
                            return
                        body = chunked_or_err
                    else:
                        raw_len = self.headers.get("Content-Length")
                        if raw_len is not None:
                            try:
                                length = max(0, int(raw_len))
                            except ValueError:
                                _log_stderr(f"[agy-mcp-proxy] reject 400 {method} {self.path}: invalid Content-Length={raw_len!r}")
                                self._send_simple(400, b'{"error":"Invalid Content-Length"}')
                                return
                            if length > 16 * 1024 * 1024:
                                _log_stderr(f"[agy-mcp-proxy] reject 413 {method} {self.path}: body length={length}")
                                self._send_simple(413, b'{"error":"Payload Too Large"}')
                                return
                            body = self.rfile.read(length) if length > 0 else b""

                upstream_host_hdr = (
                    f"[{proxy._upstream_host}]:{proxy._upstream_port}"
                    if ":" in proxy._upstream_host
                    else f"{proxy._upstream_host}:{proxy._upstream_port}"
                )
                fwd_headers: dict[str, str] = {
                    "Host": upstream_host_hdr,
                    "Authorization": f"Bearer {proxy._bearer_token}",
                    "Connection": "close",
                }
                for h_name in ("Content-Type", "Accept", "Mcp-Session-Id", "Last-Event-ID", "MCP-Protocol-Version"):
                    val = self.headers.get(h_name)
                    if val is not None:
                        fwd_headers[h_name] = val
                if method == "POST":
                    fwd_headers["Content-Length"] = str(len(body))

                conn: http.client.HTTPConnection | None = None
                headers_sent = False
                is_sse = False
                try:
                    # GET 握手用 15s，进入 SSE 流式循环后立即清除空闲读超时，绝不再每 30s 强杀 SSE 长连接
                    timeout = 300.0 if method != "GET" else 15.0
                    conn = http.client.HTTPConnection(
                        proxy._upstream_host,
                        proxy._upstream_port,
                        timeout=timeout,
                    )
                    proxy._register_conn(conn)
                    conn.request(method, proxy._upstream_path, body=body if method == "POST" else None, headers=fwd_headers)
                    resp = conn.getresponse()
                    if resp.status >= 400:
                        _log_stderr(f"[agy-mcp-proxy] upstream status={resp.status} {method} {self.path}")
                    ctype = resp.getheader("Content-Type") or ""
                    is_sse = "text/event-stream" in ctype.lower()
                    if not is_sse:
                        payload = resp.read()
                        headers_sent = True
                        self.send_response(resp.status, resp.reason)
                        for k, v in resp.getheaders():
                            kl = k.lower()
                            if kl in ("transfer-encoding", "connection", "keep-alive", "server", "date"):
                                continue
                            self.send_header(k, v)
                        if resp.getheader("Content-Length") is None:
                            self.send_header("Content-Length", str(len(payload)))
                        self.send_header("Connection", "close")
                        self.end_headers()
                        if payload:
                            self.wfile.write(payload)
                        self.wfile.flush()
                    else:
                        headers_sent = True
                        self.send_response(resp.status, resp.reason)
                        for k, v in resp.getheaders():
                            kl = k.lower()
                            if kl in ("transfer-encoding", "connection", "keep-alive", "content-length", "server", "date"):
                                continue
                            self.send_header(k, v)
                        self.send_header("Connection", "close")
                        self.end_headers()
                        self.wfile.flush()
                        # 清除上游 socket 空闲读超时；由上游 15s keepalive 与 proxy.stop() 主动关连兜底
                        if conn.sock is not None:
                            conn.sock.settimeout(None)
                        while not proxy._stop_event.is_set():
                            chunk = resp.read1(4096)
                            if not chunk:
                                if not proxy._stop_event.is_set():
                                    _log_stderr(f"[agy-mcp-proxy] upstream SSE EOF {method} {self.path}")
                                break
                            self.wfile.write(chunk)
                            self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    # 下游客户端主动关闭连接属常规行为（如 agy.exe 退出/重连）
                    pass
                except Exception as exc:
                    if not proxy._stop_event.is_set():
                        tag = "SSE" if is_sse else method
                        _log_stderr(f"[agy-mcp-proxy] upstream error ({tag} {self.path}): {exc!r}")
                    if not headers_sent:
                        try:
                            self._send_simple(502, b'{"error":"Upstream host MCP unavailable"}')
                        except Exception:
                            pass
                finally:
                    if conn is not None:
                        proxy._unregister_conn(conn)
                        try:
                            conn.close()
                        except Exception:
                            pass
                    self.close_connection = True

            def _send_simple(self, code: int, body: bytes) -> None:
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()
                self.close_connection = True

            def do_POST(self) -> None:  # noqa: N802
                self._forward("POST")

            def do_GET(self) -> None:  # noqa: N802
                self._forward("GET")

            def do_DELETE(self) -> None:  # noqa: N802
                self._forward("DELETE")

        class _ReusableThreadingServer(ThreadingHTTPServer):
            allow_reuse_address = True
            daemon_threads = True

        self._stop_event.clear()
        self._server = _ReusableThreadingServer(("127.0.0.1", 0), _ProxyHandler)
        self._port = int(self._server.server_address[1])
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.1},
            name="agy-mcp-auth-proxy",
            daemon=True,
        )
        self._thread.start()
        return self.url

    def stop(self) -> None:
        self._stop_event.set()
        self._close_active_conns()
        srv = self._server
        self._server = None
        if srv is not None:
            try:
                srv.shutdown()
            except Exception:
                pass
            try:
                srv.server_close()
            except Exception:
                pass
        t = self._thread
        self._thread = None
        if t is not None and t.is_alive():
            try:
                t.join(timeout=0.5)
            except Exception:
                pass


def _extract_json_text(raw: str) -> tuple[bool, Any, str]:
    text = raw.strip()
    if not text:
        return False, None, ""
    m = _JSON_FENCE_RE.match(text)
    if m:
        text = m.group(1).strip()
    try:
        parsed = json.loads(text)
        return True, parsed, json.dumps(parsed, ensure_ascii=False)
    except Exception:
        pass
    # 尝试定位最外层 {...} 或 [...]，按最先出现的定界符顺序尝试解析
    candidates: list[tuple[int, str]] = []
    for open_ch, close_ch in (("{", "}"), ("[", "]")):
        start = text.find(open_ch)
        if start >= 0:
            candidates.append((start, close_ch))
    candidates.sort(key=lambda item: item[0])
    for start, close_ch in candidates:
        end = text.rfind(close_ch)
        if start < end:
            candidate = text[start : end + 1]
            try:
                parsed = json.loads(candidate)
                return True, parsed, json.dumps(parsed, ensure_ascii=False)
            except Exception:
                pass
    return False, None, raw.strip()


def _parse_usage_dict(raw: Any) -> dict[str, int]:
    if not isinstance(raw, dict):
        return {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "thinking_tokens": 0,
        }
    return {
        "input_tokens": int(raw.get("input_tokens") or 0),
        "output_tokens": int(raw.get("output_tokens") or 0),
        "cache_read_tokens": int(raw.get("cache_read_tokens") or 0),
        "thinking_tokens": int(raw.get("thinking_tokens") or 0),
    }


def _diff_usage(cur: dict[str, int], prev: dict[str, int]) -> UsageStats:
    def _d(k: str) -> int:
        c = cur.get(k, 0)
        p = prev.get(k, 0)
        return c - p if c >= p else c

    return UsageStats(
        input_tokens=_d("input_tokens"),
        output_tokens=_d("output_tokens"),
        cached_tokens=_d("cache_read_tokens"),
        reasoning_tokens=_d("thinking_tokens"),
    )


class _PersistentAgyProcess:
    """管理单个常驻的 `agy --input-format stream-json --output-format stream-json` 子进程。"""

    def __init__(
        self,
        *,
        lane: str,
        binary: str,
        cwd: Path,
        model: str,
        settings_path: Path,
        effort: str | None = None,
        mode: str | None = None,
        dangerously_skip_permissions: bool = False,
        add_dirs: list[str] | None = None,
        resume_conversation_id: str | None = None,
    ) -> None:
        self.lane = lane
        self.binary = binary
        self.cwd = cwd
        self.model = model
        self.settings_path = settings_path
        self.effort = effort
        self.mode = mode
        self.dangerously_skip_permissions = dangerously_skip_permissions
        self.add_dirs = add_dirs or []
        self.conversation_id: str | None = resume_conversation_id

        self.proc: subprocess.Popen[str] | None = None
        self.events: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.turns_completed: int = 0
        self.last_context_input_tokens: int = 0
        self.last_cumulative_usage: dict[str, int] = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "thinking_tokens": 0,
        }
        # 标记本次启动是否使用 `--conversation` 续连已有历史会话：
        # 续连首轮 `result.usage` 是整段历史累计值，绝不能直接减去 0 计成单轮消费（P0 爆预算根因）。
        self._resumed_baseline_pending: bool = bool(resume_conversation_id)
        self._stderr_tail: list[str] = []
        self._stderr_lock = threading.Lock()

    def is_alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def _build_args(self) -> list[str]:
        args = [
            self.binary,
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--model",
            self.model,
            "--disable-slash-commands",
            "--settings",
            str(self.settings_path),
        ]
        if self.effort:
            args.extend(["--effort", self.effort])
        if self.dangerously_skip_permissions:
            args.append("--dangerously-skip-permissions")
        elif self.mode in ("auto", "accept-edits", "plan"):
            args.extend(["--mode", self.mode])
        if self.conversation_id:
            args.extend(["--conversation", self.conversation_id])
        for d in self.add_dirs:
            if d:
                args.extend(["--add-dir", d])
        return args

    def start(self) -> None:
        if self.is_alive():
            return
        self.cwd.mkdir(parents=True, exist_ok=True)
        self.events = queue.Queue()
        self.turns_completed = 0
        self.last_context_input_tokens = 0
        self.last_cumulative_usage = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "thinking_tokens": 0,
        }
        self._resumed_baseline_pending = bool(self.conversation_id)
        with self._stderr_lock:
            self._stderr_tail.clear()

        env = _build_sanitized_env()
        args = self._build_args()
        _log_stderr(f"启动 agy[{self.lane}] model={self.model} resume={self.conversation_id or '-'} cwd={self.cwd}")

        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        self.proc = subprocess.Popen(
            args,
            cwd=str(self.cwd),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            env=env,
            creationflags=creationflags,
        )

        threading.Thread(
            target=self._pump_stdout,
            args=(self.proc, self.events),
            name=f"agy-{self.lane}-stdout",
            daemon=True,
        ).start()
        threading.Thread(
            target=self._pump_stderr,
            args=(self.proc,),
            name=f"agy-{self.lane}-stderr",
            daemon=True,
        ).start()

    def _pump_stdout(self, proc: subprocess.Popen[str], out_q: queue.Queue[dict[str, Any] | None]) -> None:
        assert proc.stdout is not None
        try:
            for line in proc.stdout:
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    parsed = json.loads(stripped)
                    if isinstance(parsed, dict):
                        out_q.put(parsed)
                except Exception as exc:
                    _log_stderr(f"agy[{self.lane}] 非 JSON stdout 行（已忽略）: {exc}: {stripped[:180]}")
        except Exception as exc:
            _log_stderr(f"agy[{self.lane}] stdout 读取异常: {exc}")
        finally:
            out_q.put(None)

    def _pump_stderr(self, proc: subprocess.Popen[str]) -> None:
        assert proc.stderr is not None
        try:
            for line in proc.stderr:
                stripped = line.rstrip()
                if not stripped:
                    continue
                with self._stderr_lock:
                    self._stderr_tail.append(stripped)
                    if len(self._stderr_tail) > 20:
                        self._stderr_tail.pop(0)
                _log_stderr(f"[agy:{self.lane}:stderr] {stripped}")
        except Exception:
            pass

    def stderr_summary(self) -> str:
        with self._stderr_lock:
            return "\n".join(self._stderr_tail[-6:]).strip()

    def send_and_stream(
        self,
        prompt: str,
        *,
        on_event: EventSink | None,
        cancel_event: threading.Event,
        timeout_ms: int | None,
    ) -> dict[str, Any]:
        """发送一轮用户消息并持续读取事件直到收到本轮 `result` 或中断/超时。"""
        if not self.is_alive():
            self.start()
        assert self.proc is not None and self.proc.stdin is not None

        started = time.monotonic()
        deadline = None if (timeout_ms is None or timeout_ms <= 0) else (started + timeout_ms / 1000.0)

        payload = {"event": "user", "message": {"content": prompt}}
        try:
            self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
        except Exception as exc:
            self.stop()
            raise RuntimeError(f"向 agy[{self.lane}] 写入请求失败: {exc}") from exc

        accumulated_text: list[str] = []
        tool_events: list[dict[str, Any]] = []
        recorded_tool_steps: dict[Any, bool] = {}
        max_step_input_tokens = 0
        step_usage_sum = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_tokens": 0,
            "thinking_tokens": 0,
        }
        saw_step_usage = False

        while True:
            if cancel_event.is_set():
                self.stop()
                return {
                    "status": "CANCELED",
                    "response": "".join(accumulated_text),
                    "error": "已按宿主取消信号中断",
                    "conversation_id": self.conversation_id,
                    "usage": UsageStats(
                        input_tokens=step_usage_sum["input_tokens"],
                        output_tokens=step_usage_sum["output_tokens"],
                        cached_tokens=step_usage_sum["cache_read_tokens"],
                        reasoning_tokens=step_usage_sum["thinking_tokens"],
                    ),
                    "duration_ms": int((time.monotonic() - started) * 1000),
                    "tool_events": tool_events,
                }

            if deadline is not None and time.monotonic() >= deadline:
                self.stop()
                return {
                    "status": "TIMEOUT",
                    "response": "".join(accumulated_text),
                    "error": f"agy[{self.lane}] 超过时限 ({timeout_ms}ms)",
                    "conversation_id": self.conversation_id,
                    "usage": UsageStats(
                        input_tokens=step_usage_sum["input_tokens"],
                        output_tokens=step_usage_sum["output_tokens"],
                        cached_tokens=step_usage_sum["cache_read_tokens"],
                        reasoning_tokens=step_usage_sum["thinking_tokens"],
                    ),
                    "duration_ms": int((time.monotonic() - started) * 1000),
                    "tool_events": tool_events,
                }

            try:
                msg = self.events.get(timeout=0.2)
            except queue.Empty:
                if not self.is_alive():
                    rc = self.proc.poll() if self.proc else -1
                    err_tail = self.stderr_summary()
                    self.stop()
                    return {
                        "status": "ERROR",
                        "response": "".join(accumulated_text),
                        "error": f"agy[{self.lane}] 子进程意外退出 (code={rc})" + (f": {err_tail}" if err_tail else ""),
                        "conversation_id": self.conversation_id,
                        "usage": UsageStats(),
                        "duration_ms": int((time.monotonic() - started) * 1000),
                        "tool_events": tool_events,
                    }
                continue

            if msg is None:
                rc = self.proc.poll() if self.proc else -1
                err_tail = self.stderr_summary()
                self.stop()
                return {
                    "status": "ERROR",
                    "response": "".join(accumulated_text),
                    "error": f"agy[{self.lane}] 流提前结束 (code={rc})" + (f": {err_tail}" if err_tail else ""),
                    "conversation_id": self.conversation_id,
                    "usage": UsageStats(),
                    "duration_ms": int((time.monotonic() - started) * 1000),
                    "tool_events": tool_events,
                }

            ev_type = msg.get("event")
            if ev_type == "init":
                cid = msg.get("conversation_id")
                if isinstance(cid, str) and cid:
                    self.conversation_id = cid
                if on_event:
                    on_event({"kind": "init", "conversationId": self.conversation_id, "init": msg.get("init")})
                continue

            if ev_type == "step_update":
                su = msg.get("step_update")
                if not isinstance(su, dict):
                    continue
                cid = su.get("conversation_id")
                if isinstance(cid, str) and cid:
                    self.conversation_id = cid
                step_type = su.get("step_type")
                state = su.get("state")
                delta = su.get("text_delta")
                if isinstance(delta, str) and delta:
                    accumulated_text.append(delta)
                    if on_event:
                        on_event({"kind": "text_delta", "delta": delta, "stepIndex": su.get("step_index")})

                if state == "DONE" and isinstance(su.get("usage"), dict):
                    u = _parse_usage_dict(su.get("usage"))
                    saw_step_usage = True
                    if u["input_tokens"] > max_step_input_tokens:
                        max_step_input_tokens = u["input_tokens"]
                    for k in step_usage_sum:
                        step_usage_sum[k] += u[k]

                if step_type == "tool":
                    tinfo = su.get("tool_info") if isinstance(su.get("tool_info"), dict) else {}
                    norm_state = str(state or "").strip().upper()
                    raw_err = tinfo.get("error")
                    has_err = raw_err is not None and str(raw_err).strip() != ""
                    is_in_progress = norm_state in ("", "ACTIVE", "RUNNING", "PENDING", "QUEUED") and not has_err
                    if is_in_progress:
                        if on_event:
                            on_event({
                                "kind": "tool_active",
                                "toolName": su.get("tool_name") or tinfo.get("name") or "unknown",
                                "stepIndex": su.get("step_index"),
                            })
                    else:
                        if norm_state != "DONE" and not has_err:
                            raw_err = f"tool step ended with state={state or 'UNKNOWN'}"
                            has_err = True
                        step_idx = su.get("step_index")
                        prev_had_err = recorded_tool_steps.get(step_idx) if step_idx is not None else None
                        # 同一步已记录过终态且未新增错误时跳过重复推送
                        if step_idx is None or prev_had_err is None or (has_err and not prev_had_err):
                            if step_idx is not None:
                                recorded_tool_steps[step_idx] = has_err
                            tool_name = su.get("tool_name") or tinfo.get("name") or "unknown"
                            t_event = {
                                "stepIndex": step_idx,
                                "toolName": tool_name,
                                "state": state or "DONE",
                                "parameters": tinfo.get("parameters"),
                                "output": tinfo.get("output"),
                                "error": raw_err,
                                "durationSeconds": su.get("duration_seconds"),
                            }
                            tool_events.append(t_event)
                            if norm_state != "DONE" or has_err:
                                try:
                                    params_preview = json.dumps(tinfo.get("parameters"), ensure_ascii=False)[:180]
                                except Exception:
                                    params_preview = str(tinfo.get("parameters"))[:180]
                                _log_stderr(
                                    f"agy[{self.lane}] tool 异常/非DONE: tool={tool_name} state={state} "
                                    f"step={step_idx} err={str(raw_err)[:240]} params={params_preview}"
                                )
                            if on_event:
                                on_event({"kind": "tool_done", "tool": t_event})
                elif on_event and not (isinstance(delta, str) and delta):
                    # 思考/规划等无 text_delta 的活跃步骤也推送保活信号，避免看门狗误判卡死
                    on_event({
                        "kind": "step_progress",
                        "stepType": step_type or "unknown",
                        "state": state or "",
                        "stepIndex": su.get("step_index"),
                    })
                continue

            if ev_type != "result" and ev_type:
                try:
                    preview = json.dumps(msg, ensure_ascii=False)[:220]
                except Exception:
                    preview = str(msg)[:220]
                _log_stderr(f"agy[{self.lane}] 收到未识别事件 event={ev_type}: {preview}")

            if ev_type == "result":
                res = msg.get("result")
                if not isinstance(res, dict):
                    res = {}
                cid = res.get("conversation_id") or self.conversation_id
                if isinstance(cid, str) and cid:
                    self.conversation_id = cid
                status = str(res.get("status") or "SUCCESS")
                cum = _parse_usage_dict(res.get("usage"))
                # 以 result.usage（官方整轮权威累计）做差分；但 `--conversation` 续连首轮
                # `last_cumulative_usage` 尚为 0，必须优先取本轮 step 级增量并同步基线，
                # 严禁把整段历史累计 token 错记为单轮消耗。
                if self._resumed_baseline_pending:
                    if saw_step_usage:
                        delta_usage = UsageStats(
                            input_tokens=step_usage_sum["input_tokens"],
                            output_tokens=step_usage_sum["output_tokens"],
                            cached_tokens=step_usage_sum["cache_read_tokens"],
                            reasoning_tokens=step_usage_sum["thinking_tokens"],
                        )
                    else:
                        delta_usage = UsageStats()
                        if cum["input_tokens"] > 0 or cum["output_tokens"] > 0:
                            _log_stderr(
                                f"agy[{self.lane}] 续连会话首轮已同步累计 usage 基线"
                                f" (cum_in={cum['input_tokens']}, cum_out={cum['output_tokens']})，跳过历史全量差分"
                            )
                    self._resumed_baseline_pending = False
                elif cum["input_tokens"] > 0 or cum["output_tokens"] > 0:
                    delta_usage = _diff_usage(cum, self.last_cumulative_usage)
                elif saw_step_usage:
                    delta_usage = UsageStats(
                        input_tokens=step_usage_sum["input_tokens"],
                        output_tokens=step_usage_sum["output_tokens"],
                        cached_tokens=step_usage_sum["cache_read_tokens"],
                        reasoning_tokens=step_usage_sum["thinking_tokens"],
                    )
                else:
                    delta_usage = UsageStats()
                self.last_cumulative_usage = cum
                self.turns_completed += 1
                # 记录本轮单次请求真实上下文水位（优先单步 input_tokens，回退增量 input_tokens；
                # 既供 light 车道按真实上下文大小轮转，也供宿主框架自动压缩识别 AGY 巨型会话）
                turn_context_tokens = (
                    max_step_input_tokens
                    if max_step_input_tokens > 0
                    else (delta_usage.input_tokens if delta_usage.input_tokens > 0 else self.last_context_input_tokens)
                )
                if turn_context_tokens > 0:
                    self.last_context_input_tokens = turn_context_tokens

                final_text = res.get("response")
                joined_accumulated = "".join(accumulated_text)
                if not isinstance(final_text, str) or (not final_text.strip() and joined_accumulated.strip()):
                    final_text = joined_accumulated
                err_msg = res.get("error") if isinstance(res.get("error"), str) and res.get("error") else None
                return {
                    "status": status,
                    "response": final_text,
                    "error": err_msg,
                    "conversation_id": self.conversation_id,
                    "usage": delta_usage,
                    "cumulative_input_tokens": cum.get("input_tokens", 0),
                    "context_input_tokens": self.last_context_input_tokens,
                    "duration_ms": int((time.monotonic() - started) * 1000),
                    "tool_events": tool_events,
                }

    def stop(self) -> None:
        proc = self.proc
        self.proc = None
        if proc is not None:
            _kill_process_tree(proc)


def _format_cli_image_block(images: list[dict[str, str]] | None) -> str:
    if not images:
        return ""
    rows: list[str] = []
    for idx, img in enumerate(images, start=1):
        p = str(img.get("path") or "").strip()
        if not p:
            continue
        mime = str(img.get("mime") or "image/png").strip()
        name = str(img.get("name") or "").strip()
        label = f" · 原名={name}" if name else ""
        rows.append(f"{idx}. `{p}` ({mime}{label})")
    if not rows:
        return ""
    return "\n".join(
        [
            "[本轮本地可读图片附件]",
            "以下图片已物化到本机可读目录，请直接调用 `read_file` 工具读取对应路径查看图像内容：",
            *rows,
        ]
    )


class AgyCliDriver(EngineDriver):
    """基于本机 `agy.exe` 的双车道常驻引擎驱动。"""

    def __init__(self) -> None:
        self._binary: str = ""
        self._data_dir: Path = Path(".")
        self._workspace_root: Path = Path(".")
        self._heavy_cwd: Path = Path(".")
        self._light_cwd: Path = Path(".")
        self._attachments_dir: Path = Path(".")
        self._host_attachments_dir: Path = Path(".")
        self._uploads_dir: Path = Path(".")
        self._session_file: Path = Path(".")
        self._heavy_settings_path: Path = Path(".")
        self._light_settings_path: Path = Path(".")
        self._mcp_cfg_path: Path | None = None
        self._mcp_auth_proxy: _LoopbackMcpAuthProxy | None = None

        self._heavy_model: str = DEFAULT_HEAVY_MODEL
        self._light_model: str = DEFAULT_LIGHT_MODEL
        self._heavy_effort: str | None = None
        self._permission_mode: str = "accept-edits"
        self._dangerously_skip_permissions: bool = False
        self._trust_full: bool = True
        self._light_rotate_turns: int = DEFAULT_LIGHT_ROTATE_TURNS
        self._light_rotate_tokens: int = DEFAULT_LIGHT_ROTATE_TOKENS
        self._cleanup_transient_enabled: bool = True

        self._heavy_proc: _PersistentAgyProcess | None = None
        self._light_proc: _PersistentAgyProcess | None = None
        self._heavy_lock = threading.Lock()
        self._light_lock = threading.Lock()
        self._saved_conversation_id: str | None = None
        self._transient_cids: set[str] = set()
        self._transient_lock = threading.Lock()
        self._clean_inflight: bool = False
        self._clean_supported: bool = True
        self._transient_cleaned_count: int = 0
        self._initialized = False

    def _protected_conversation_ids(self) -> set[str]:
        protected: set[str] = set()
        if isinstance(self._saved_conversation_id, str) and self._saved_conversation_id.strip():
            protected.add(self._saved_conversation_id.strip())
        if self._heavy_proc is not None and self._heavy_proc.conversation_id:
            protected.add(self._heavy_proc.conversation_id.strip())
        return protected

    def _track_transient_cid(self, cid: str | None) -> bool:
        if not self._cleanup_transient_enabled or not isinstance(cid, str):
            return False
        cleaned = cid.strip()
        if not _is_valid_conversation_id(cleaned) or cleaned in self._protected_conversation_ids():
            return False
        with self._transient_lock:
            if len(self._transient_cids) >= MAX_TRACKED_TRANSIENT_CIDS:
                # 有界防内存增长：丢弃最旧一批前先保留最新
                while len(self._transient_cids) >= MAX_TRACKED_TRANSIENT_CIDS:
                    self._transient_cids.pop()
            self._transient_cids.add(cleaned)
        return True

    def _drain_transient_cids(self) -> list[str]:
        protected = self._protected_conversation_ids()
        with self._transient_lock:
            cids = [c for c in self._transient_cids if _is_valid_conversation_id(c) and c not in protected]
            self._transient_cids.clear()
        return cids

    def _requeue_transient_cids(self, cids: list[str]) -> None:
        if not cids:
            return
        protected = self._protected_conversation_ids()
        with self._transient_lock:
            for cid in cids:
                cleaned = cid.strip() if isinstance(cid, str) else ""
                if (
                    _is_valid_conversation_id(cleaned)
                    and cleaned not in protected
                    and len(self._transient_cids) < MAX_TRACKED_TRANSIENT_CIDS
                ):
                    self._transient_cids.add(cleaned)

    def _run_transient_cleanup(self, cids: list[str], *, timeout_sec: float) -> int:
        if not cids or not self._binary or not self._clean_supported:
            return 0
        protected = self._protected_conversation_ids()
        filtered = [
            cleaned
            for c in cids
            if isinstance(c, str)
            for cleaned in (c.strip(),)
            if _is_valid_conversation_id(cleaned) and cleaned not in protected
        ]
        if not filtered:
            return 0

        cleaned = 0
        deadline = time.monotonic() + max(0.2, timeout_sec)
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        env = _build_sanitized_env()

        for offset in range(0, len(filtered), DEFAULT_TRANSIENT_CLEAN_BATCH):
            batch = filtered[offset : offset + DEFAULT_TRANSIENT_CLEAN_BATCH]
            remaining = deadline - time.monotonic()
            if remaining <= 0.05:
                self._requeue_transient_cids(filtered[offset:])
                break
            cmd = [self._binary, "conversations", "clean", "--yes", "--", *batch]
            try:
                res = subprocess.run(
                    cmd,
                    cwd=str(self._light_cwd) if self._light_cwd.exists() else None,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=remaining,
                    check=False,
                    env=env,
                    creationflags=creationflags,
                )
            except subprocess.TimeoutExpired:
                self._requeue_transient_cids(filtered[offset:])
                _log_stderr(f"清理瞬态 CLI 对话超时（剩余 {len(filtered) - offset} 条，留待下次重试）")
                break
            except Exception as exc:
                self._requeue_transient_cids(filtered[offset:])
                _log_stderr(f"清理瞬态 CLI 对话异常: {exc}")
                break

            if res.returncode == 0:
                cleaned += len(batch)
                continue

            err_text = (res.stderr or res.stdout or "").lower()
            if "unknown" in err_text or "unrecognized" in err_text or "invalid subcommand" in err_text:
                self._clean_supported = False
                _log_stderr("当前 agy CLI 版本不支持 `conversations clean`，已停用自动瞬态清理")
                break
            self._requeue_transient_cids(filtered[offset:])
            _log_stderr(f"agy conversations clean 返回非零 ({res.returncode}): {(res.stderr or res.stdout).strip()[:200]}")
            break

        if cleaned > 0:
            with self._transient_lock:
                self._transient_cleaned_count += cleaned
                total_cleaned = self._transient_cleaned_count
            _log_stderr(f"已自动回收 {cleaned} 个瞬态 CLI 对话（累计 {total_cleaned}）")
        return cleaned

    def _schedule_transient_cleanup(self) -> None:
        if not self._cleanup_transient_enabled or not self._clean_supported or not self._binary:
            return
        with self._transient_lock:
            if self._clean_inflight or not self._transient_cids:
                return
            self._clean_inflight = True

        def _worker() -> None:
            try:
                while True:
                    batch = self._drain_transient_cids()
                    if not batch:
                        break
                    cleaned = self._run_transient_cleanup(batch, timeout_sec=DEFAULT_TRANSIENT_CLEAN_TIMEOUT_SEC)
                    if cleaned == 0:
                        break
            finally:
                with self._transient_lock:
                    self._clean_inflight = False

        threading.Thread(target=_worker, name="agy-transient-clean", daemon=True).start()

    def _write_isolation_manifests(self, sandbox_dir: Path) -> None:
        """在运行沙箱 `.agents/` 写入官方发现清单 `rules.json` / `plugins.json`，阻断全局规则与重名插件反向注入。"""
        agents_dir = sandbox_dir / ".agents"
        _atomic_write_json(
            agents_dir / "rules.json",
            {"exclude": list(_ISOLATED_EXCLUDED_RULES)},
        )
        _atomic_write_json(
            agents_dir / "plugins.json",
            {"exclude": list(_ISOLATED_EXCLUDED_PLUGINS)},
        )

    def initialize(self, config: dict[str, Any]) -> dict[str, Any]:
        if self._mcp_auth_proxy is not None:
            self._mcp_auth_proxy.stop()
            self._mcp_auth_proxy = None

        self._binary = _resolve_agy_binary(config.get("binaryPath"))
        self._data_dir = Path(str(config.get("dataDir") or ".")).resolve()
        self._workspace_root = Path(str(config.get("workspaceRoot") or self._data_dir / "workspace")).resolve()
        sandbox_root_raw = config.get("sandboxRoot")
        if isinstance(sandbox_root_raw, str) and sandbox_root_raw.strip():
            sandbox_root = Path(sandbox_root_raw.strip()).resolve()
            self._heavy_cwd = sandbox_root / "agy-runtime"
            self._light_cwd = sandbox_root / "agy-runtime-light"
            # 附件目录与 agy-runtime 同级隔离，避免轻车道 --add-dir 向上扫描误发现 heavy 的 .agents/mcp_config.json
            self._attachments_dir = sandbox_root / "agy-attachments"
        else:
            self._heavy_cwd = self._data_dir / "agy-runtime"
            self._light_cwd = self._data_dir / "agy-runtime-light"
            self._attachments_dir = self._data_dir / "agy-attachments"
        self._host_attachments_dir = self._data_dir / "agy-attachments"
        self._uploads_dir = self._data_dir / "media" / "uploads"
        self._heavy_cwd.mkdir(parents=True, exist_ok=True)
        self._light_cwd.mkdir(parents=True, exist_ok=True)
        self._attachments_dir.mkdir(parents=True, exist_ok=True)

        parent_git = _find_parent_git_root(self._heavy_cwd)
        if parent_git is not None:
            _log_stderr(
                f"提示：agy 沙箱目录位于 Git 仓库内 ({parent_git})，已写入 .agents/rules.json 与 plugins.json "
                "排除全局规则与冲突插件；生产环境建议配置仓外 dataDir 或 sandboxRoot 以完全切断父仓 .agents 扫描。"
            )
        self._write_isolation_manifests(self._heavy_cwd)
        self._write_isolation_manifests(self._light_cwd)

        self._session_file = self._data_dir / "plugin-data" / "linre-agy-engine" / "session.json"
        self._heavy_model = str(config.get("heavyModel") or DEFAULT_HEAVY_MODEL).strip()
        self._light_model = str(config.get("lightModel") or DEFAULT_LIGHT_MODEL).strip()
        effort = config.get("effort")
        self._heavy_effort = str(effort).strip() if isinstance(effort, str) and effort.strip() else None

        perm = str(config.get("permissionMode") or "accept-edits").strip()
        self._permission_mode = perm
        self._dangerously_skip_permissions = perm == "dangerously-skip-permissions"
        self._trust_full = bool(config.get("trustFull", True))
        self._light_rotate_turns = max(1, int(config.get("lightRotateTurns") or DEFAULT_LIGHT_ROTATE_TURNS))
        self._light_rotate_tokens = max(4_000, int(config.get("lightRotateTokens") or DEFAULT_LIGHT_ROTATE_TOKENS))
        self._cleanup_transient_enabled = bool(config.get("cleanupTransientOnRotate", True))

        # 写入会话级 settings（绝不污染全局 ~/.gemini/antigravity-cli/settings.json）
        self._heavy_settings_path = self._heavy_cwd / "settings.heavy.json"
        self._light_settings_path = self._light_cwd / "settings.light.json"

        heavy_settings: dict[str, Any] = {
            "allowNonWorkspaceAccess": self._trust_full,
            "disableSlashCommands": True,
            "historySize": 0,
            "permissions": {
                "allow": [
                    "mcp(linre-host/*)",
                ],
                "deny": list(_ISOLATED_DENY_MCPS),
            },
        }
        if not self._dangerously_skip_permissions and self._permission_mode in ("auto", "accept-edits", "plan"):
            heavy_settings["agentMode"] = self._permission_mode

        light_settings: dict[str, Any] = {
            "allowNonWorkspaceAccess": False,
            "disableSlashCommands": True,
            "historySize": 0,
            # 注意：不可设 "strict"——strict 会覆盖 permissions.allow 强制审批，
            # 导致无头模式下 read_file 读取附件图被自动拒绝。用 request-review + deny 全部副作用工具，
            # 仅通过 allow: ["read_file(*)"] + --add-dir 放行受控附件只读。
            "toolPermission": "request-review",
            "permissions": {
                "allow": [
                    "read_file(*)",
                ],
                "deny": [
                    "command(*)",
                    "write_file(*)",
                    "read_url(*)",
                    "execute_url(*)",
                    "download_url(*)",
                    "mcp(*)",
                ],
            },
        }
        _atomic_write_json(self._heavy_settings_path, heavy_settings, restricted=True)
        _atomic_write_json(self._light_settings_path, light_settings, restricted=True)

        # 写入工作区 MCP 桥配置（经进程内 loopback 代理内存注入 Bearer Token，严禁明文 Token 落盘）
        bridge_url = config.get("hostMcpUrl")
        bridge_token = config.get("hostMcpToken")
        mcp_cfg_path = self._heavy_cwd / ".agents" / "mcp_config.json"
        self._mcp_cfg_path = mcp_cfg_path
        if isinstance(bridge_url, str) and bridge_url and isinstance(bridge_token, str) and bridge_token:
            proxy = _LoopbackMcpAuthProxy(bridge_url, bridge_token)
            proxy_url = proxy.start()
            self._mcp_auth_proxy = proxy
            _atomic_write_json(
                mcp_cfg_path,
                {
                    "mcpServers": {
                        "linre-host": {
                            "serverUrl": proxy_url,
                            "timeoutSeconds": 300,
                        }
                    }
                },
                restricted=True,
            )
        elif mcp_cfg_path.exists():
            try:
                mcp_cfg_path.unlink()
            except Exception:
                pass

        self._saved_conversation_id = self._load_saved_conversation_id()
        self._initialized = True
        return {
            "driver": "agy-cli",
            "binaryPath": self._binary,
            "heavyModel": self._heavy_model,
            "lightModel": self._light_model,
            "conversationId": self._saved_conversation_id,
            "hasSavedSession": self._saved_conversation_id is not None,
        }

    def _load_saved_conversation_id(self) -> str | None:
        if not self._session_file.is_file():
            return None
        try:
            data = json.loads(self._session_file.read_text(encoding="utf-8"))
            cid = data.get("conversationId")
            saved_model = data.get("heavyModel")
            if isinstance(cid, str) and cid.strip():
                if saved_model and saved_model != self._heavy_model:
                    _log_stderr(f"heavy 模型变更 ({saved_model} -> {self._heavy_model})，将开启新会话")
                    return None
                return cid.strip()
        except Exception as exc:
            _log_stderr(f"读取历史会话文件失败（忽略并开新会话）: {exc}")
        return None

    def _save_conversation_id(self, cid: str | None) -> None:
        self._saved_conversation_id = cid
        _atomic_write_json(
            self._session_file,
            {
                "conversationId": cid,
                "heavyModel": self._heavy_model,
                "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            },
        )

    def has_active_session(self) -> bool:
        if self._heavy_proc is not None and self._heavy_proc.conversation_id:
            return True
        return self._saved_conversation_id is not None

    def _ensure_heavy_proc(self, model_override: str | None) -> _PersistentAgyProcess:
        target_model = (model_override or self._heavy_model).strip()
        if self._heavy_proc is not None:
            if self._heavy_proc.model != target_model:
                self._heavy_proc.stop()
                self._heavy_proc = None
            elif not self._heavy_proc.is_alive():
                # 进程掉线但保留 conversation_id 以便 --conversation 自动续连
                if self._heavy_proc.conversation_id:
                    self._saved_conversation_id = self._heavy_proc.conversation_id
                self._heavy_proc = None

        if self._heavy_proc is None:
            add_dirs = list(dict.fromkeys([
                str(self._workspace_root),
                str(self._attachments_dir),
                str(self._host_attachments_dir),
                str(self._uploads_dir),
            ]))
            self._heavy_proc = _PersistentAgyProcess(
                lane="heavy",
                binary=self._binary,
                cwd=self._heavy_cwd,
                model=target_model,
                settings_path=self._heavy_settings_path,
                effort=self._heavy_effort,
                mode=None if self._dangerously_skip_permissions else self._permission_mode,
                dangerously_skip_permissions=self._dangerously_skip_permissions,
                add_dirs=add_dirs,
                resume_conversation_id=self._saved_conversation_id,
            )
            self._heavy_proc.start()
        return self._heavy_proc

    def run_turn(
        self,
        prompt: str,
        *,
        request_id: str,
        on_event: EventSink,
        cancel_event: threading.Event,
        model_override: str | None = None,
        timeout_ms: int | None = None,
        images: list[dict[str, str]] | None = None,
    ) -> TurnResult:
        with self._heavy_lock:
            target_model = (model_override or self._heavy_model).strip()
            had_saved = self._saved_conversation_id is not None
            proc = self._ensure_heavy_proc(target_model)

            img_block = _format_cli_image_block(images)
            effective_prompt = f"{prompt}\n\n{img_block}" if img_block else prompt

            def _wrapped_event(ev: dict[str, Any]) -> None:
                on_event({"requestId": request_id, "lane": "heavy", **ev})

            raw = proc.send_and_stream(
                effective_prompt,
                on_event=_wrapped_event,
                cancel_event=cancel_event,
                timeout_ms=timeout_ms,
            )

            session_reset = False
            # 如果带着历史 conversation_id 续连直接报错，自动丢弃旧 ID 开新会话重试一次
            if (
                raw["status"] == "ERROR"
                and had_saved
                and proc.turns_completed == 0
                and not cancel_event.is_set()
                and not raw.get("response")
            ):
                _log_stderr(f"续连旧会话 {self._saved_conversation_id} 失败（{raw.get('error')}），自动开启新会话重试")
                proc.stop()
                self._heavy_proc = None
                self._save_conversation_id(None)
                session_reset = True
                proc = self._ensure_heavy_proc(target_model)
                raw = proc.send_and_stream(
                    effective_prompt,
                    on_event=_wrapped_event,
                    cancel_event=cancel_event,
                    timeout_ms=timeout_ms,
                )

            cid = raw.get("conversation_id")
            if isinstance(cid, str) and cid and raw["status"] == "SUCCESS":
                if cid != self._saved_conversation_id:
                    self._save_conversation_id(cid)

            return TurnResult(
                text=str(raw.get("response") or ""),
                status=str(raw.get("status") or "ERROR"),
                model=target_model,
                conversation_id=cid if isinstance(cid, str) else None,
                usage=raw["usage"],
                duration_ms=int(raw.get("duration_ms") or 0),
                error=raw.get("error"),
                session_reset=session_reset,
                tool_events=list(raw.get("tool_events") or []),
                context_input_tokens=int(raw.get("context_input_tokens") or 0),
            )

    def _ensure_light_proc(self, model_override: str | None) -> _PersistentAgyProcess:
        target_model = (model_override or self._light_model).strip()
        if self._light_proc is not None:
            should_rotate = (
                self._light_proc.model != target_model
                or not self._light_proc.is_alive()
                or self._light_proc.turns_completed >= self._light_rotate_turns
                # 按单轮上下文水位（而非全生命周期累计和）判定轮转，避免每 3 次调用就强杀冷启动白烧 4.4s
                or self._light_proc.last_context_input_tokens >= self._light_rotate_tokens
            )
            if should_rotate:
                old_cid = self._light_proc.conversation_id
                self._light_proc.stop()
                self._light_proc = None
                if self._track_transient_cid(old_cid):
                    self._schedule_transient_cleanup()

        if self._light_proc is None:
            light_add_dirs = list(dict.fromkeys([
                str(self._attachments_dir),
                str(self._host_attachments_dir),
                str(self._uploads_dir),
            ]))
            self._light_proc = _PersistentAgyProcess(
                lane="light",
                binary=self._binary,
                cwd=self._light_cwd,
                model=target_model,
                settings_path=self._light_settings_path,
                add_dirs=light_add_dirs,
                resume_conversation_id=None,
            )
            self._light_proc.start()
        return self._light_proc

    def _oneshot_json_schema(
        self,
        *,
        prompt: str,
        model: str,
        json_schema: dict[str, Any],
        timeout_ms: int,
        cancel_event: threading.Event,
        add_dirs: list[str] | None = None,
    ) -> GenerateResult:
        started = time.monotonic()
        schema_file: Path | None = None
        proc: subprocess.Popen[str] | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                suffix=".schema.json",
                prefix="linre-agy-",
                dir=str(self._light_cwd),
                delete=False,
                encoding="utf-8",
            ) as f:
                json.dump(json_schema, f, ensure_ascii=False)
                schema_file = Path(f.name)

            args = [
                self._binary,
                "-p",
                prompt,
                "--model",
                model,
                "--disable-slash-commands",
                "--output-format",
                "json",
                "--json-schema",
                str(schema_file),
                "--settings",
                str(self._light_settings_path),
            ]
            for d in add_dirs or []:
                if d:
                    args.extend(["--add-dir", d])
            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
            proc = subprocess.Popen(
                args,
                cwd=str(self._light_cwd),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=_build_sanitized_env(),
                creationflags=creationflags,
            )

            comm_result: dict[str, Any] = {"stdout": "", "stderr": "", "error": None}
            comm_done = threading.Event()

            def _drain_pipes() -> None:
                assert proc is not None
                try:
                    out, err = proc.communicate()
                    comm_result["stdout"] = out or ""
                    comm_result["stderr"] = err or ""
                except Exception as exc:
                    comm_result["error"] = exc
                finally:
                    comm_done.set()

            reader_thread = threading.Thread(
                target=_drain_pipes,
                name="agy-oneshot-comm",
                daemon=True,
            )
            reader_thread.start()

            deadline = started + max(0.2, timeout_ms / 1000.0)
            while not comm_done.wait(timeout=0.1):
                if cancel_event.is_set():
                    _kill_process_tree(proc)
                    reader_thread.join(timeout=2.0)
                    raise RuntimeError("light json_schema 请求已取消")
                if time.monotonic() >= deadline:
                    _kill_process_tree(proc)
                    reader_thread.join(timeout=2.0)
                    raise TimeoutError(f"light json_schema 请求超时 ({timeout_ms}ms)")

            if comm_result["error"] is not None:
                raise comm_result["error"]
            stdout = str(comm_result["stdout"])
            stderr = str(comm_result["stderr"])
            if proc.returncode != 0:
                raise RuntimeError(f"agy -p --json-schema 失败 (code={proc.returncode}): {stderr.strip() or stdout.strip()}")
            envelope = json.loads(stdout.strip())
            oneshot_cid = envelope.get("conversation_id") or envelope.get("conversationId")
            if self._track_transient_cid(oneshot_cid if isinstance(oneshot_cid, str) else None):
                self._schedule_transient_cleanup()
            if envelope.get("status") != "SUCCESS":
                raise RuntimeError(f"agy json_schema 返回失败状态: {envelope.get('error') or envelope.get('status')}")
            u = _parse_usage_dict(envelope.get("usage"))
            structured = envelope.get("structured_output")
            resp_text = str(envelope.get("response") or "")
            if structured is not None and not resp_text.strip():
                resp_text = json.dumps(structured, ensure_ascii=False)
            return GenerateResult(
                text=resp_text.strip(),
                model=model,
                usage=UsageStats(
                    input_tokens=u["input_tokens"],
                    output_tokens=u["output_tokens"],
                    cached_tokens=u["cache_read_tokens"],
                    reasoning_tokens=u["thinking_tokens"],
                ),
                duration_ms=int((time.monotonic() - started) * 1000),
                structured_output=structured,
            )
        finally:
            if proc is not None and proc.poll() is None:
                _kill_process_tree(proc)
            if schema_file is not None and schema_file.exists():
                try:
                    schema_file.unlink()
                except Exception:
                    pass

    def generate(
        self,
        *,
        lane: str,
        input_text: str,
        instructions: str | None,
        json_schema: dict[str, Any] | None,
        timeout_ms: int,
        cancel_event: threading.Event,
        model_override: str | None = None,
        images: list[dict[str, str]] | None = None,
    ) -> GenerateResult:
        with self._light_lock:
            target_model = (
                model_override
                or (self._heavy_model if lane == "heavy" else self._light_model)
            ).strip()

            img_block = _format_cli_image_block(images)
            if img_block:
                parts: list[str] = [
                    "[无状态多模态看图评估任务] 忽略本会话此前任何历史消息。"
                    "你必须先调用 `read_file` 工具打开下方列出的每一张本地图片文件并亲眼查看画面内容，"
                    "严禁在未调用 `read_file` 的情况下猜测画面或输出“未附原图 / 文本车道”。"
                    "除 `read_file` 查看图片外，禁止调用其他任何工具。"
                ]
            else:
                parts = [
                    "[无状态独立评估任务] 忽略本会话此前任何历史消息，禁止调用任何工具，仅根据本次输入直接作答。"
                ]
            if instructions and instructions.strip():
                parts.append(f"【系统指令】\n{instructions.strip()}")
            if json_schema is not None:
                parts.append(
                    "【输出格式强约束】只输出严格符合以下 JSON Schema 的单个 JSON 对象，"
                    "禁止包含 Markdown 代码块围栏或任何额外文字：\n"
                    + json.dumps(json_schema, ensure_ascii=False)
                )
            parts.append(f"【本次输入】\n{input_text}")
            if img_block:
                parts.append(img_block)
            prompt = "\n\n".join(parts)

            light_add_dirs = list(dict.fromkeys([
                str(self._attachments_dir),
                str(self._host_attachments_dir),
                str(self._uploads_dir),
            ]))
            proc = self._ensure_light_proc(target_model)
            # 常驻热会话速度极快；带图任务多一跳 read_file，给足最低 35s 兜底
            min_timeout = 35_000 if img_block else 20_000
            effective_timeout = max(min_timeout, int(timeout_ms or 30_000))
            raw = proc.send_and_stream(
                prompt,
                on_event=None,
                cancel_event=cancel_event,
                timeout_ms=effective_timeout,
            )
            # 若带图请求被旧纯文本会话惯性带偏（未调用 read_file 或吐出“未附原图/文本车道”），
            # 主动轮转一个干净 light 进程再看一次图，防止脏结论污染图库。
            if (
                img_block
                and not cancel_event.is_set()
                and (
                    raw["status"] != "SUCCESS"
                    or not _used_read_file_successfully(raw.get("tool_events"))
                    or bool(_UNREAD_IMAGE_HINT_RE.search(str(raw.get("response") or "")))
                )
            ):
                _log_stderr(
                    "agy[light] 带图请求未实际读图或异常，轮转干净 light 进程重试一次"
                )
                old_cid = proc.conversation_id
                proc.stop()
                self._light_proc = None
                if self._track_transient_cid(old_cid):
                    self._schedule_transient_cleanup()
                proc = self._ensure_light_proc(target_model)
                raw = proc.send_and_stream(
                    prompt,
                    on_event=None,
                    cancel_event=cancel_event,
                    timeout_ms=effective_timeout,
                )
            if raw["status"] != "SUCCESS":
                if json_schema is not None and not cancel_event.is_set():
                    _log_stderr(f"light 常驻流失败（{raw.get('error')}），回退到单发 --json-schema")
                    return self._oneshot_json_schema(
                        prompt=prompt,
                        model=target_model,
                        json_schema=json_schema,
                        timeout_ms=max(30_000, effective_timeout),
                        cancel_event=cancel_event,
                        add_dirs=light_add_dirs,
                    )
                raise RuntimeError(raw.get("error") or f"agy[light] 失败: {raw['status']}")

            text = str(raw.get("response") or "").strip()
            structured_output: Any = None
            if json_schema is not None:
                ok, parsed, canonical = _extract_json_text(text)
                if ok:
                    text = canonical
                    structured_output = parsed
                else:
                    _log_stderr("light 常驻流未返回合法 JSON，自动回退单发 --json-schema 校验")
                    return self._oneshot_json_schema(
                        prompt=prompt,
                        model=target_model,
                        json_schema=json_schema,
                        timeout_ms=max(30_000, effective_timeout),
                        cancel_event=cancel_event,
                        add_dirs=light_add_dirs,
                    )

            return GenerateResult(
                text=text,
                model=target_model,
                usage=raw["usage"],
                duration_ms=int(raw.get("duration_ms") or 0),
                structured_output=structured_output,
            )

    def reset_session(self, reason: str = "manual") -> dict[str, Any]:
        with self._heavy_lock:
            old_cid = self._saved_conversation_id
            if self._heavy_proc is not None:
                self._heavy_proc.stop()
                self._heavy_proc = None
            self._save_conversation_id(None)
            _log_stderr(f"已重置 heavy 会话 (reason={reason}, old={old_cid})")
            return {"ok": True, "previousConversationId": old_cid, "reason": reason}

    def status(self) -> dict[str, Any]:
        with self._transient_lock:
            pending_cleanups = len(self._transient_cids)
            cleaned_count = self._transient_cleaned_count
        return {
            "initialized": self._initialized,
            "driver": "agy-cli",
            "binaryPath": self._binary,
            "heavyModel": self._heavy_model,
            "lightModel": self._light_model,
            "heavyAlive": self._heavy_proc.is_alive() if self._heavy_proc else False,
            "heavyTurns": self._heavy_proc.turns_completed if self._heavy_proc else 0,
            "conversationId": (
                self._heavy_proc.conversation_id
                if self._heavy_proc and self._heavy_proc.conversation_id
                else self._saved_conversation_id
            ),
            "lightAlive": self._light_proc.is_alive() if self._light_proc else False,
            "lightTurns": self._light_proc.turns_completed if self._light_proc else 0,
            "pendingTransientCleanups": pending_cleanups,
            "transientCleanedCount": cleaned_count,
        }

    def close(self) -> None:
        if self._heavy_proc is not None:
            self._heavy_proc.stop()
            self._heavy_proc = None
        if self._light_proc is not None:
            old_light_cid = self._light_proc.conversation_id
            self._light_proc.stop()
            self._light_proc = None
            self._track_transient_cid(old_light_cid)
        if self._mcp_auth_proxy is not None:
            self._mcp_auth_proxy.stop()
            self._mcp_auth_proxy = None
        if self._mcp_cfg_path is not None and self._mcp_cfg_path.exists():
            try:
                self._mcp_cfg_path.unlink()
            except Exception:
                pass
        # 退出时快速回收积压的瞬态 light / oneshot CLI 会话（严格限制在 1.2s 内，防撞穿 3s shutdown 线）
        pending = self._drain_transient_cids()
        if pending:
            self._run_transient_cleanup(pending, timeout_sec=CLOSE_TRANSIENT_CLEAN_TIMEOUT_SEC)
