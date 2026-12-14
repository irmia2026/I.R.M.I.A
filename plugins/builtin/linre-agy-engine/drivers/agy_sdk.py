"""预留的 Google Antigravity Python SDK (`google-antigravity`) 驱动。

当用户在 config.json 中将 `engine.agy.driver` 切换为 `"agy-sdk"`，并在独立 Python 3.10-3.13
环境中安装 `google-antigravity`（配合 GEMINI_API_KEY / Vertex AI / 本地 LiteRT 或 Ollama）时，
可通过与 `agy-cli` 完全相同的协议接入 L.i.N.R.E 宿主，无需修改宿主代码。
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import threading
import time
from typing import Any

from .base import EngineDriver, EventSink, GenerateResult, TurnResult, UsageStats


async def _wait_cancel_event(cancel_event: threading.Event) -> None:
    while not cancel_event.is_set():
        await asyncio.sleep(0.05)


class AgySdkDriver(EngineDriver):
    """基于 google-antigravity Python SDK 的驱动实现（按需惰性导入）。"""

    def __init__(self) -> None:
        self._config: dict[str, Any] = {}
        self._conversation_id: str | None = None
        self._save_dir: Path | None = None
        self._heavy_model: str = "gemini-3.8-flash"
        self._light_model: str = "gemini-3.8-flash"
        self._lock = threading.Lock()
        self._agy_mod: Any = None

    def initialize(self, config: dict[str, Any]) -> dict[str, Any]:
        try:
            import google.antigravity as agy  # type: ignore[import-not-found]
        except Exception as exc:
            raise RuntimeError(
                "已选择 agy-sdk 驱动，但当前 Python 环境未安装 google-antigravity。"
                "注意：google-antigravity 需要 Python 3.10-3.13（可用 uv 创建 venv 并 pip install google-antigravity），"
                "且仅支持 GEMINI_API_KEY / Vertex AI / 本地模型（不支持个人订阅 OAuth；"
                "若要复用本机 Antigravity 个人订阅，请将 engine.agy.driver 保持为 'agy-cli'）。"
                f" 原始错误: {exc}"
            ) from exc

        self._agy_mod = agy
        self._config = dict(config)
        data_dir = Path(str(config.get("dataDir") or ".")).resolve()
        self._save_dir = data_dir / "plugin-data" / "linre-agy-engine" / "sdk-sessions"
        self._save_dir.mkdir(parents=True, exist_ok=True)
        self._heavy_model = str(config.get("heavyModel") or "gemini-3.8-flash").strip()
        self._light_model = str(config.get("lightModel") or "gemini-3.8-flash").strip()
        return {
            "driver": "agy-sdk",
            "heavyModel": self._heavy_model,
            "lightModel": self._light_model,
            "conversationId": self._conversation_id,
            "hasSavedSession": self._conversation_id is not None,
        }

    def _build_local_config(self, *, model: str, with_host_mcp: bool) -> Any:
        agy = self._agy_mod
        kwargs: dict[str, Any] = {
            "model": model,
        }
        if self._save_dir is not None and with_host_mcp:
            kwargs["save_dir"] = str(self._save_dir)
            if self._conversation_id:
                kwargs["conversation_id"] = self._conversation_id
        api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if api_key:
            kwargs["api_key"] = api_key
        if with_host_mcp:
            bridge_url = self._config.get("hostMcpUrl")
            bridge_token = self._config.get("hostMcpToken")
            if isinstance(bridge_url, str) and bridge_url:
                headers = {"Authorization": f"Bearer {bridge_token}"} if bridge_token else None
                mcp_cls = getattr(agy.types, "McpStreamableHttpServer", None)
                if mcp_cls is not None:
                    server_kwargs: dict[str, Any] = {"name": "linre-host", "url": bridge_url}
                    if headers:
                        server_kwargs["headers"] = headers
                    kwargs["mcp_servers"] = [mcp_cls(**server_kwargs)]
        return agy.LocalAgentConfig(**kwargs)

    def has_active_session(self) -> bool:
        return self._conversation_id is not None

    def _build_chat_payload(self, prompt: str, images: list[dict[str, str]] | None) -> Any:
        if not images:
            return prompt
        image_cls = getattr(self._agy_mod, "Image", None)
        if image_cls is None:
            types_mod = getattr(self._agy_mod, "types", None)
            image_cls = getattr(types_mod, "Image", None) if types_mod is not None else None
        if image_cls is None or not hasattr(image_cls, "from_file"):
            return prompt
        parts: list[Any] = [prompt]
        for img in images:
            path_str = str(img.get("path") or "").strip()
            if not path_str:
                continue
            p = Path(path_str)
            if not p.is_file():
                continue
            parts.append(image_cls.from_file(str(p)))
        return parts if len(parts) > 1 else prompt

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
        with self._lock:
            started = time.monotonic()
            model = (model_override or self._heavy_model).strip()
            if cancel_event.is_set():
                return TurnResult(
                    text="",
                    status="CANCELED",
                    model=model,
                    conversation_id=self._conversation_id,
                    duration_ms=0,
                    error="已按宿主取消信号中断",
                )
            cfg = self._build_local_config(model=model, with_host_mcp=True)
            timeout_sec = (timeout_ms / 1000.0) if (timeout_ms is not None and timeout_ms > 0) else None

            async def _run() -> TurnResult:
                chunks: list[str] = []
                active_cid: list[str | None] = [self._conversation_id]

                async def _do_turn() -> TurnResult:
                    async with self._agy_mod.Agent(config=cfg) as agent:
                        active_cid[0] = getattr(agent, "conversation_id", self._conversation_id)
                        payload = self._build_chat_payload(prompt, images)
                        response = await agent.chat(payload)
                        async for token in response:
                            if cancel_event.is_set():
                                return TurnResult(
                                    text="".join(chunks),
                                    status="CANCELED",
                                    model=model,
                                    conversation_id=getattr(agent, "conversation_id", active_cid[0]),
                                    duration_ms=int((time.monotonic() - started) * 1000),
                                    error="已按宿主取消信号中断",
                                )
                            chunks.append(token)
                            on_event({"requestId": request_id, "lane": "heavy", "kind": "text_delta", "delta": token})
                        self._conversation_id = getattr(agent, "conversation_id", active_cid[0])
                        return TurnResult(
                            text="".join(chunks),
                            status="SUCCESS",
                            model=model,
                            conversation_id=self._conversation_id,
                            duration_ms=int((time.monotonic() - started) * 1000),
                        )

                work_task = asyncio.create_task(_do_turn())
                cancel_task = asyncio.create_task(_wait_cancel_event(cancel_event))
                try:
                    done, _pending = await asyncio.wait(
                        {work_task, cancel_task},
                        timeout=timeout_sec,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if work_task in done:
                        return work_task.result()
                    work_task.cancel()
                    try:
                        await work_task
                    except BaseException:
                        pass
                    if cancel_task in done or cancel_event.is_set():
                        return TurnResult(
                            text="".join(chunks),
                            status="CANCELED",
                            model=model,
                            conversation_id=active_cid[0],
                            duration_ms=int((time.monotonic() - started) * 1000),
                            error="已按宿主取消信号中断",
                        )
                    return TurnResult(
                        text="".join(chunks),
                        status="TIMEOUT",
                        model=model,
                        conversation_id=active_cid[0],
                        duration_ms=int((time.monotonic() - started) * 1000),
                        error=f"agy-sdk 超过时限 ({timeout_ms}ms)",
                    )
                finally:
                    if not work_task.done():
                        work_task.cancel()
                        try:
                            await work_task
                        except BaseException:
                            pass
                    if not cancel_task.done():
                        cancel_task.cancel()
                        try:
                            await cancel_task
                        except asyncio.CancelledError:
                            pass

            return asyncio.run(_run())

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
        started = time.monotonic()
        model = (model_override or (self._heavy_model if lane == "heavy" else self._light_model)).strip()
        if cancel_event.is_set():
            raise RuntimeError("agy-sdk generate 请求已取消")
        cfg = self._build_local_config(model=model, with_host_mcp=False)
        prompt = input_text
        if instructions:
            prompt = f"{instructions}\n\n{input_text}"
        if json_schema is not None:
            prompt += "\n\n只输出严格符合该 JSON Schema 的纯 JSON：\n" + json.dumps(json_schema, ensure_ascii=False)
        timeout_sec = (timeout_ms / 1000.0) if (timeout_ms is not None and timeout_ms > 0) else None

        async def _run() -> GenerateResult:
            async def _do_generate() -> GenerateResult:
                async with self._agy_mod.Agent(config=cfg) as agent:
                    payload = self._build_chat_payload(prompt, images)
                    resp = await agent.chat(payload)
                    text = await resp.text()
                    return GenerateResult(
                        text=str(text).strip(),
                        model=model,
                        duration_ms=int((time.monotonic() - started) * 1000),
                    )

            work_task = asyncio.create_task(_do_generate())
            cancel_task = asyncio.create_task(_wait_cancel_event(cancel_event))
            try:
                done, _pending = await asyncio.wait(
                    {work_task, cancel_task},
                    timeout=timeout_sec,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if work_task in done:
                    return work_task.result()
                work_task.cancel()
                try:
                    await work_task
                except BaseException:
                    pass
                if cancel_task in done or cancel_event.is_set():
                    raise RuntimeError("agy-sdk generate 请求已取消")
                raise TimeoutError(f"agy-sdk generate 请求超时 ({timeout_ms}ms)")
            finally:
                if not work_task.done():
                    work_task.cancel()
                    try:
                        await work_task
                    except BaseException:
                        pass
                if not cancel_task.done():
                    cancel_task.cancel()
                    try:
                        await cancel_task
                    except asyncio.CancelledError:
                        pass

        return asyncio.run(_run())

    def reset_session(self, reason: str = "manual") -> dict[str, Any]:
        old = self._conversation_id
        self._conversation_id = None
        return {"ok": True, "previousConversationId": old, "reason": reason}

    def status(self) -> dict[str, Any]:
        return {
            "initialized": self._agy_mod is not None,
            "driver": "agy-sdk",
            "heavyModel": self._heavy_model,
            "lightModel": self._light_model,
            "conversationId": self._conversation_id,
        }

    def close(self) -> None:
        return None
