"""L.i.N.R.E AGY 引擎驱动抽象层。"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
import threading
from typing import Any, Callable


@dataclass
class UsageStats:
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    reasoning_tokens: int = 0

    def to_dict(self) -> dict[str, int]:
        return {
            "inputTokens": max(0, int(self.input_tokens)),
            "outputTokens": max(0, int(self.output_tokens)),
            "cachedTokens": max(0, int(self.cached_tokens)),
            "reasoningTokens": max(0, int(self.reasoning_tokens)),
        }


@dataclass
class TurnResult:
    text: str
    status: str
    model: str
    conversation_id: str | None = None
    reasoning: str = ""
    usage: UsageStats = field(default_factory=UsageStats)
    duration_ms: int = 0
    error: str | None = None
    session_reset: bool = False
    tool_events: list[dict[str, Any]] = field(default_factory=list)
    context_input_tokens: int = 0

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "text": self.text,
            "status": self.status,
            "model": self.model,
            "conversationId": self.conversation_id,
            "reasoning": self.reasoning,
            "usage": self.usage.to_dict(),
            "durationMs": max(0, int(self.duration_ms)),
            "sessionReset": self.session_reset,
            "toolEvents": self.tool_events,
        }
        if self.context_input_tokens > 0:
            out["contextInputTokens"] = int(self.context_input_tokens)
        if self.error is not None:
            out["error"] = self.error
        return out


@dataclass
class GenerateResult:
    text: str
    model: str
    usage: UsageStats = field(default_factory=UsageStats)
    duration_ms: int = 0
    structured_output: Any = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "text": self.text,
            "model": self.model,
            "usage": self.usage.to_dict(),
            "durationMs": max(0, int(self.duration_ms)),
        }
        if self.structured_output is not None:
            out["structuredOutput"] = self.structured_output
        return out


EventSink = Callable[[dict[str, Any]], None]


class EngineDriver(ABC):
    """统一驱动接口，支持 heavy 主循环流式 Turn 与 light 辅助车道生成。"""

    @abstractmethod
    def initialize(self, config: dict[str, Any]) -> dict[str, Any]:
        """按宿主下发配置初始化驱动，返回就绪元数据。"""

    @abstractmethod
    def has_active_session(self) -> bool:
        """当前 heavy 车道是否已存在可续聊的会话上下文。"""

    @abstractmethod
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
        """在 heavy 常驻会话中执行一轮完整 Turn 并实时推送流式事件。"""

    @abstractmethod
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
        """执行一次单轮文本或结构化 JSON 生成（主要用于 light 车道）。"""

    @abstractmethod
    def reset_session(self, reason: str = "manual") -> dict[str, Any]:
        """重置 heavy 会话（如 /compact、/handoff 之后切新上下文）。"""

    @abstractmethod
    def status(self) -> dict[str, Any]:
        """返回驱动当前健康状态、会话 ID 与计数。"""

    @abstractmethod
    def close(self) -> None:
        """优雅关闭并清理全部子进程。"""
