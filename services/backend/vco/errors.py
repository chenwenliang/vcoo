"""说明书：docs/reference/errors.md（改这里时同步更新）。"""

from __future__ import annotations

from typing import Any

ERROR_CODES: dict[str, tuple[int, bool]] = {
    "request.invalid": (422, False),
    "request.csrf_failed": (403, False),
    "request.too_large": (413, False),
    "auth.required": (401, False),
    "auth.session_expired": (401, False),
    "auth.captcha_invalid": (400, False),
    "auth.captcha_expired": (400, False),
    "auth.bad_credentials": (400, False),
    "auth.login_locked": (429, True),
    "auth.email_taken": (409, False),
    "auth.register_limited": (429, True),
    "auth.reset_unavailable": (503, False),
    "auth.reset_invalid": (400, False),
    "auth.rate_limited": (429, True),
    "auth.google_not_configured": (503, False),
    "auth.google_failed": (400, False),
    "auth.google_cancelled": (400, False),
    "auth.account_uses_other_method": (409, False),
    "auth.identity_in_use": (409, False),
    "auth.last_identity": (409, False),
    "auth.exchange_invalid": (400, False),
    "auth.refresh_invalid": (401, False),
    "auth.account_disabled": (403, False),
    "auth.password_change_required": (403, False),
    "terms.version_outdated": (409, False),
    "not_found": (404, False),
    "profile.endpoint_invalid": (422, False),
    "profile.endpoint_blocked": (422, False),
    "profile.key_required": (422, False),
    "profile.model_duplicate": (422, False),
    "profile.changed_during_test": (409, False),
    "model.auth_failed": (400, False),
    "model.quota_exceeded": (400, False),
    "model.rate_limited": (429, True),
    "model.not_found": (400, False),
    "model.timeout": (504, True),
    "model.provider_error": (502, True),
    "model.invalid_response": (502, False),
    "model.unexpected_redirect": (502, False),
    "model.network_error": (502, True),
    "model.not_for_subtitles": (422, False),
    "model.free_tier_too_limited": (422, False),
    "model.echo_mismatch": (422, False),
    "job.idempotency_conflict": (409, False),
    "job.active_exists": (409, False),
    "job.invalid_transition": (409, False),
    "job.source_exists": (409, False),
    "version.not_continuable": (409, False),
    "audio.chunk_conflict": (409, False),
    "audio.not_accepting": (409, False),
    "audio.rate_limited": (429, True),
    "events.cursor_expired": (410, False),
    "video.invalid": (422, False),
    "library.nothing_to_export": (409, False),
    "library.not_shareable": (409, False),
    "service.unavailable": (503, True),
    "internal": (500, True),
}


# 单独一组：文字只在管理后台的中英语言包里，不进用户网站的三语语言包
ADMIN_ERROR_CODES: dict[str, tuple[int, bool]] = {
    "admin.bad_credentials": (400, False),
    "admin.login_locked": (429, True),
    "admin.disabled": (403, False),
    "admin.session_expired": (401, False),
    "admin.password_change_required": (403, False),
    "admin.forbidden": (403, False),
    "admin.conflict": (409, False),
    "admin.last_super": (409, False),
    "admin.self_disable": (409, False),
    "admin.account_taken": (409, False),
    "admin.role_taken": (409, False),
    "admin.role_in_use": (409, False),
    "admin.role_locked": (409, False),
    "admin.super_only": (403, False),
    "admin.out_of_scope": (403, False),
    "admin.self_super": (409, False),
    "admin.self_reset": (409, False),
    "admin.model_taken": (409, False),
    "admin.model_locked": (409, False),
    "admin.price_taken": (409, False),
    "admin.price_fetch_expired": (409, False),
    "admin.price_odd": (409, False),
    "admin.mail_password_required": (409, False),
    "admin.mail_test_limited": (429, True),
    "admin.mail_host_blocked": (422, False),
    "admin.release_invalid": (422, False),
    "admin.release_store_failed": (503, True),
}

_ALL_CODES = {**ERROR_CODES, **ADMIN_ERROR_CODES}


class AppError(Exception):
    def __init__(self, code: str, message: str = "", details: dict[str, Any] | None = None, status: int | None = None):
        if code not in _ALL_CODES:
            raise ValueError(f"未登记的错误码 {code}")
        super().__init__(message or code)
        self.code = code
        self.message = message or code
        self.details = details or {}
        default_status, self.retryable = _ALL_CODES[code]
        self.status = status or default_status
