#!/usr/bin/env python3
"""L.i.N.R.E AGY Python 引擎插件常驻 Worker（JSON-RPC 2.0 over stdio）。

协议方法：
- `initialize`: 配置驱动（agy-cli / agy-sdk）、模型、工作区与宿主 MCP 桥地址
- `turn/run`: 在 heavy 常驻会话执行一轮完整 Turn（执行期间通过通知 `engine/event` 实时推送流式增量）
- `turn/cancel`: 中断正在进行的 heavy 或 light 请求（支持 /stop 急停）
- `model/generate`: 在 light 车道执行无状态文本/结构化 JSON 生成（不阻塞 heavy）
- `session/reset`: 重置 heavy 会话（供 /compact 或 /handoff 换新会话）
- `engine/status`: 查询双车道存活状态、conversationId 与轮次计数
- `shutdown`: 优雅清理全部子进程并退出

纪律：
- stdout 永远只写合法的单行 JSON-RPC 2.0 消息（UTF-8），全部诊断日志走 stderr。
- 每条请求独立派发到工作线程执行，确保 heavy 长思考期间 light 与 cancel 随时即时响应。
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import threading
import traceback
from typing import Any

# 禁止在内置插件目录生成 __pycache__/*.pyc，防止污染包内容哈希
sys.dont_write_bytecode = True

# 确保包目录在 sys.path（支持直接以绝对路径 python engine_worker.py 启动）
_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

from drivers import AgyCliDriver, AgySdkDriver, EngineDriver  # noqa: E402


def _configure_utf8_stdio() -> None:
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
    except Exception:
        pass


def _parse_images_param(raw: Any) -> list[dict[str, str]] | None:
    if not isinstance(raw, list) or not raw:
        return None
    out: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        path_val = item.get("path")
        if not isinstance(path_val, str) or not path_val.strip():
            continue
        entry: dict[str, str] = {
            "path": path_val.strip(),
            "mime": str(item.get("mime") or "image/png").strip(),
        }
        name_val = item.get("name")
        if isinstance(name_val, str) and name_val.strip():
            entry["name"] = name_val.strip()
        out.append(entry)
    return out or None


class JsonRpcWorker:
    def __init__(self) -> None:
        self._write_lock = threading.Lock()
        self._driver: EngineDriver | None = None
        self._driver_lock = threading.Lock()
        self._inflight_cancels: dict[str, threading.Event] = {}
        self._cancel_lock = threading.Lock()
        self._stop_event = threading.Event()

    def _write_json(self, obj: dict[str, Any]) -> None:
        line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
        with self._write_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    def send_result(self, req_id: Any, result: Any) -> None:
        self._write_json({"jsonrpc": "2.0", "id": req_id, "result": result})

    def send_error(self, req_id: Any, code: int, message: str, data: Any = None) -> None:
        err: dict[str, Any] = {"code": code, "message": message}
        if data is not None:
            err["data"] = data
        self._write_json({"jsonrpc": "2.0", "id": req_id, "error": err})

    def send_notification(self, method: str, params: dict[str, Any]) -> None:
        self._write_json({"jsonrpc": "2.0", "method": method, "params": params})

    def _require_driver(self) -> EngineDriver:
        driver = self._driver
        if driver is None:
            raise RuntimeError("引擎尚未 initialize")
        return driver

    def _handle_request(self, req_id: Any, method: str, params: dict[str, Any]) -> None:
        req_key = str(req_id)
        cancel_ev = threading.Event()
        with self._cancel_lock:
            self._inflight_cancels[req_key] = cancel_ev

        try:
            if method == "initialize":
                driver_name = str(params.get("driver") or "agy-cli").strip().lower()
                with self._driver_lock:
                    if self._driver is not None:
                        self._driver.close()
                    if driver_name == "agy-sdk":
                        drv: EngineDriver = AgySdkDriver()
                    elif driver_name == "agy-cli":
                        drv = AgyCliDriver()
                    else:
                        raise ValueError(f"不支持的 AGY 驱动类型: {driver_name}（仅支持 agy-cli / agy-sdk）")
                    info = drv.initialize(params)
                    self._driver = drv
                self.send_result(req_id, info)
                return

            if method == "turn/cancel":
                target_id = params.get("requestId")
                cancelled: list[str] = []
                with self._cancel_lock:
                    if target_id is not None:
                        ev = self._inflight_cancels.get(str(target_id))
                        if ev is not None:
                            ev.set()
                            cancelled.append(str(target_id))
                    else:
                        for k, ev in self._inflight_cancels.items():
                            if k != req_key:
                                ev.set()
                                cancelled.append(k)
                self.send_result(req_id, {"ok": True, "cancelled": cancelled})
                return

            if method == "turn/run":
                driver = self._require_driver()
                prompt = params.get("prompt")
                if not isinstance(prompt, str) or not prompt.strip():
                    raise ValueError("turn/run 缺少非空 prompt")
                model_override = params.get("model") if isinstance(params.get("model"), str) else None
                timeout_ms = int(params["timeoutMs"]) if isinstance(params.get("timeoutMs"), (int, float)) else None
                images = _parse_images_param(params.get("images"))

                def _emit_event(ev: dict[str, Any]) -> None:
                    self.send_notification("engine/event", ev)

                res = driver.run_turn(
                    prompt,
                    request_id=req_key,
                    on_event=_emit_event,
                    cancel_event=cancel_ev,
                    model_override=model_override,
                    timeout_ms=timeout_ms,
                    images=images,
                )
                self.send_result(req_id, res.to_dict())
                return

            if method == "model/generate":
                driver = self._require_driver()
                lane = str(params.get("lane") or "light")
                input_text = params.get("input")
                if not isinstance(input_text, str) or not input_text.strip():
                    raise ValueError("model/generate 缺少非空 input")
                instructions = params.get("instructions") if isinstance(params.get("instructions"), str) else None
                json_schema = params.get("jsonSchema") if isinstance(params.get("jsonSchema"), dict) else None
                timeout_ms = int(params.get("timeoutMs") or 30_000)
                model_override = params.get("model") if isinstance(params.get("model"), str) else None
                images = _parse_images_param(params.get("images"))

                res = driver.generate(
                    lane=lane,
                    input_text=input_text,
                    instructions=instructions,
                    json_schema=json_schema,
                    timeout_ms=timeout_ms,
                    cancel_event=cancel_ev,
                    model_override=model_override,
                    images=images,
                )
                self.send_result(req_id, res.to_dict())
                return

            if method == "session/reset":
                driver = self._require_driver()
                reason = str(params.get("reason") or "manual")
                self.send_result(req_id, driver.reset_session(reason))
                return

            if method == "engine/status":
                driver = self._driver
                if driver is None:
                    self.send_result(req_id, {"initialized": False})
                else:
                    self.send_result(req_id, driver.status())
                return

            if method == "shutdown":
                self._stop_event.set()
                with self._driver_lock:
                    if self._driver is not None:
                        self._driver.close()
                        self._driver = None
                self.send_result(req_id, {"ok": True})
                return

            self.send_error(req_id, -32601, f"未知方法: {method}")
        except Exception as exc:
            sys.stderr.write(f"[linre-agy-engine] 处理 {method} 异常: {exc}\n{traceback.format_exc()}\n")
            sys.stderr.flush()
            if req_id is not None:
                self.send_error(req_id, -32000, str(exc))
        finally:
            with self._cancel_lock:
                self._inflight_cancels.pop(req_key, None)

    def serve_forever(self) -> int:
        _configure_utf8_stdio()
        try:
            for line in sys.stdin:
                if self._stop_event.is_set():
                    break
                raw = line.strip()
                if not raw:
                    continue
                try:
                    msg = json.loads(raw)
                except Exception as exc:
                    self.send_error(None, -32700, f"JSON 解析失败: {exc}")
                    continue
                if not isinstance(msg, dict) or not isinstance(msg.get("method"), str):
                    if "id" in msg:
                        self.send_error(msg.get("id"), -32600, "非法 JSON-RPC 请求")
                    continue

                req_id = msg.get("id")
                method = msg["method"]
                params = msg.get("params")
                if params is None:
                    params = {}
                if not isinstance(params, dict):
                    if req_id is not None:
                        self.send_error(req_id, -32602, "params 必须是对象")
                    continue

                if method == "shutdown":
                    self._handle_request(req_id, method, params)
                    break

                threading.Thread(
                    target=self._handle_request,
                    args=(req_id, method, params),
                    name=f"rpc-{method}-{req_id}",
                    daemon=True,
                ).start()
        finally:
            with self._driver_lock:
                if self._driver is not None:
                    self._driver.close()
                    self._driver = None
        return 0


if __name__ == "__main__":
    os.environ.setdefault("PYTHONUTF8", "1")
    raise SystemExit(JsonRpcWorker().serve_forever())
