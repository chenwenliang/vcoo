"""纯规则，不依赖数据库（需求 8.4）。说明书：docs/reference/modules.md 1.10、errors.md 第五节、events.md（改这里时同步更新）。"""

from __future__ import annotations

TERMINAL = frozenset({"completed", "partial", "failed", "cancelled"})
ACTIVE = frozenset({"created", "probing", "awaiting_capture", "running", "waiting_input", "blocked_configuration"})

TRANSITIONS: dict[str, frozenset[str]] = {
    "created": frozenset({"probing", "cancelled", "failed"}),
    "probing": frozenset({"running", "awaiting_capture", "blocked_configuration", "cancelled", "failed"}),
    "awaiting_capture": frozenset({"running", "blocked_configuration", "cancelled", "failed"}),
    "running": frozenset({"waiting_input", "blocked_configuration", "completed", "partial", "failed", "cancelled"}),
    "waiting_input": frozenset({"running", "partial", "completed", "cancelled", "failed"}),
    # 恢复后重新验证配置
    "blocked_configuration": frozenset({"probing", "cancelled"}),
    "completed": frozenset(),
    "partial": frozenset(),
    "failed": frozenset(),
    "cancelled": frozenset(),
}

TERMINAL_EVENT = {"completed": "job.completed", "partial": "job.partial", "failed": "job.failed", "cancelled": "job.cancelled"}

assert set(TRANSITIONS) == TERMINAL | ACTIVE


def can_transition(src: str, dst: str) -> bool:
    return dst in TRANSITIONS.get(src, frozenset())

JOB_ERROR_CODES = (
    "configuration.translation_missing",
    "configuration.asr_missing",
    "configuration.profile_missing",
    "configuration.key_missing",
    "configuration.capability_unverified",
    "model.auth_failed",
    "model.quota_exceeded",
    "model.not_found",
    "model.unexpected_redirect",
    "model.rate_limited",
    "source.invalid",
    "source.track_missing",
    "translation.all_failed",
    "capture.no_audio",
    "job.blocked_expired",
    "source.changed",
    "job.internal_error",
)
