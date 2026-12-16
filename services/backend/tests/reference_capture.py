"""说明书示例采集（PLAN-028-v2-R1）。用法见 docs/reference/README.md“维护规则”。

只有 `pytest -p tests.reference_capture --reference-capture=<文件夹>` 时才登记为 pytest 部件并开始记录。
"""

from __future__ import annotations

import json
import os
import re
import threading
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import httpx

API_PREFIX = "/api/v1/"
PLACEHOLDER = "<占位>"
RAW_FILE = "capture-raw.jsonl"
SUMMARY_FILE = "capture-summary.json"
ROUTES_FILE = "routes.json"

# 名字里含这些词的字段、查询参数、文字里的“名字=值”，值一律换成占位；含这些词的请求头、回答头只用来登记秘密原值（头不进记录）
SENSITIVE_WORDS = ("password", "passwd", "pwd", "token", "secret", "key", "answer", "credential", "cookie", "authorization", "csrf", "verifier", "challenge", "signature", "otp", "nonce")
# 名字含上面的词、但值不是秘密的（长度规则、已打码的值、计数）
NOT_SECRET = frozenset({"has_key", "key_mask", "password_mask", "must_change_password", "password_forbidden", "password_max", "password_max_len", "password_min_len", "password_pattern", "tokens_in", "tokens_out", "bad_key"})
# 这几个接口回答里的 key 是报表、告警的分组名，不是密钥；别处的 key 照样当秘密
KEY_FIELD = "key"
KEY_IS_GROUP_NAME = frozenset({"/api/v1/admin/usage/report", "/api/v1/admin/ops/alerts"})
# 名字不含上面的词、但值是一次性凭证的查询参数（Google 登录回调）
SENSITIVE_QUERY = frozenset({"code", "state"})
# 请求和回答里叫 code 的字段：错误码（小写字母和下划线，或带点分段）、货币代码照原样留；其余（一次性登录码、数字验证码）当秘密
CODE_FIELD = "code"
CODE_SUFFIX = "_code"  # verification_code、invite_code 之类按同一条规则；error_code 的值是错误码，照原样留
PLAIN_CODE_RE = re.compile(r"^(?:[a-z_]{1,19}|[a-z0-9_]+(?:\.[a-z0-9_]+)+|[A-Z]{3})$")
# 最后搜索时一并搜的环境变量：前一组按 , : 拆开，后一组是地址、只取其中的密码
ENV_SECRET_LISTS = ("VCO_TOKEN_SECRET", "VCO_MASTER_KEYS", "VCO_GOOGLE_CLIENT_SECRET")
ENV_SECRET_URLS = ("VCO_DATABASE_URL",)
# 当文字记录内容的类型；其余类型只记类型与大小
TEXT_TYPES = ("application/json", "text/plain", "text/csv", "application/x-subrip")
STREAM_TYPE = "text/event-stream"
MAX_STRING = 300  # 超过这个长度的字符串只记长度（图片、整段文件）
MIN_SECRET_LEN = 8  # 最后搜索漏网的秘密时，短于这个长度的值不搜（会误中普通文字）
MIN_SECRET_CHARS = 3  # 只有一两种字符的值（测试里凑数的 "x" * 200）不是凭证，不搜：同样的凑数值会被别的测试当成不存在的编号放进地址
# 够长且字符够杂的秘密按子串搜；其余按整词搜（测试里凑数的 xxxx、abcdefgh 会碰巧是别的值的一部分）
STRONG_SECRET_LEN = 16
STRONG_SECRET_CHARS = 5
COOKIE_ATTRS = frozenset({"path", "domain", "max-age", "expires", "samesite"})  # Set-Cookie 里的属性，不是凭证
FOUND_LINES_SHOWN = 5  # 搜到漏网的秘密时，每个最多列出几个所在的行号

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
ID_RE = re.compile(r"\b([a-z]{2,10})_[a-z2-7]{24}\b")  # vco/ids.py：前缀 + 24 位
JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b")
PARAM_RE = re.compile(r"(?<![\w-])([A-Za-z_][\w-]*)=([^&\s\"'<>#]+)")  # 文字和地址里的“名字=值”


def is_sensitive(name: str) -> bool:
    n = name.lower()
    return n not in NOT_SECRET and any(w in n for w in SENSITIVE_WORDS)


def is_secret_param(name: str) -> bool:
    return name.lower() in SENSITIVE_QUERY or is_sensitive(name)


def load_templates(openapi: dict) -> list[tuple[str, re.Pattern]]:
    """接口定义里的路径模板，固定路径排在带参数的前面（/jobs/active 先于 /jobs/{job_id}）。"""
    paths = sorted(openapi["paths"], key=lambda p: (p.count("{"), p))
    return [(p, re.compile("^" + re.sub(r"\\\{[^/]+?\\\}", "[^/]+", re.escape(p)) + "$")) for p in paths]


def match_template(templates: list[tuple[str, re.Pattern]], path: str) -> str | None:
    return next((t for t, rx in templates if rx.match(path)), None)


class Sanitizer:
    """一条记录内：同一个邮箱、同一个编号对应同一个占位；见过的秘密原值记在 secrets 里供最后搜索。"""

    def __init__(self, secrets: dict[str, set[str]], template: str | None = None):
        self.secrets = secrets
        self.key_is_group_name = template in KEY_IS_GROUP_NAME
        self.emails: dict[str, str] = {}
        self.ids: dict[str, str] = {}

    def _secret(self, value, source: str) -> str:
        for v in value if isinstance(value, (list, tuple)) else [value]:
            if isinstance(v, str) and len(v) >= MIN_SECRET_LEN and len(set(v)) >= MIN_SECRET_CHARS:
                self.secrets.setdefault(v, set()).add(source)
        return PLACEHOLDER

    def text(self, s: str) -> str:
        if len(s) > MAX_STRING:
            return f"<省略，共 {len(s)} 个字符>"
        s = JWT_RE.sub(lambda m: self._secret(m.group(0), "文字里的 JWT"), s)
        s = PARAM_RE.sub(lambda m: f"{m.group(1)}=" + self._secret(m.group(2), f"文字里的 {m.group(1)}=") if is_secret_param(m.group(1)) else m.group(0), s)
        s = EMAIL_RE.sub(lambda m: self.emails.setdefault(m.group(0).lower(), f"user{len(self.emails) + 1}@example.com"), s)
        return ID_RE.sub(lambda m: self.ids.setdefault(m.group(0), f"{m.group(1)}_示例{len(self.ids) + 1}"), s)

    def value(self, v, name: str = ""):
        group_name = name == KEY_FIELD and self.key_is_group_name
        if name and is_sensitive(name) and not group_name and not (v is None or v == "" or isinstance(v, bool)):
            return self._secret(v if isinstance(v, (str, list)) else str(v), name)
        if (name == CODE_FIELD or name.endswith(CODE_SUFFIX)) and isinstance(v, str) and v and not PLAIN_CODE_RE.match(v):
            return self._secret(v, name)
        if isinstance(v, dict):
            return {(self.text(k) if isinstance(k, str) else k): self.value(x, k if isinstance(k, str) else "") for k, x in v.items()}
        if isinstance(v, list):
            return [self.value(x) for x in v]
        return self.text(v) if isinstance(v, str) else v

    def query(self, pairs: list[tuple[str, str]]) -> dict:
        return {k: (self._secret(v, f"查询参数 {k}") if k in SENSITIVE_QUERY and v else self.value(v, k)) for k, v in pairs}

    def headers(self, headers: httpx.Headers) -> None:
        """请求头、回答头不进记录；只把里面的秘密原值记下来，最后搜索用。"""
        for k, v in headers.multi_items():
            if not is_sensitive(k):
                continue
            self._secret([v, *(v.split() if k.lower() == "authorization" else [])], f"头 {k}")  # 连同 Bearer 后面的令牌本身
            for part in re.split(r"[;,]\s*", v):
                attr, eq, val = part.partition("=")
                if eq and attr.strip().lower() not in COOKIE_ATTRS:
                    self._secret(val, f"头 {k}")


def _body(san: Sanitizer, content_type: str, content: bytes):
    kind = content_type.split(";")[0].strip().lower()
    if not content:
        return None
    if kind == "application/json":
        try:
            return san.value(json.loads(content))
        except ValueError:
            return {"不是合法的 JSON": True, "大小": len(content)}
    if kind in TEXT_TYPES or kind == "application/x-www-form-urlencoded":
        text = content.decode("utf-8", "replace")
        if kind == "application/x-www-form-urlencoded":
            return san.query(parse_qsl(text, keep_blank_values=True))
        return san.text(text)
    return {"类型": kind or "未注明", "大小": len(content)}


def current_test(env_value: str) -> str:
    """pytest 写的“测试名 (阶段)”→ 测试名；参数部分去掉（里面可能就是测试用的密码、整个安装包的内容）。"""
    name = env_value.rsplit(" (", 1)[0]
    return re.sub(r"\[.*\]$", "[参数化]", name, flags=re.DOTALL)


def leaked(secret: str, text: str) -> bool:
    """秘密原值有没有出现在 text 里（原样，或写进 JSON 后带转义的样子）。"""
    strong = len(secret) >= STRONG_SECRET_LEN and len(set(secret)) >= STRONG_SECRET_CHARS
    for form in {secret, json.dumps(secret, ensure_ascii=False)[1:-1]}:
        if form in text and (strong or re.search(r"(?<![A-Za-z0-9])" + re.escape(form) + r"(?![A-Za-z0-9])", text)):
            return True
    return False


def env_secrets() -> dict[str, set[str]]:
    found: dict[str, set[str]] = {}
    for name in ENV_SECRET_LISTS:
        for part in re.split(r"[,:]", os.environ.get(name, "")):
            found.setdefault(part, set()).add(f"环境变量 {name}")
    for name in ENV_SECRET_URLS:
        found.setdefault(urlsplit(os.environ.get(name, "")).password or "", set()).add(f"环境变量 {name} 里的密码")
    return {k: v for k, v in found.items() if len(k) >= MIN_SECRET_LEN}


class Capture:
    def __init__(self, out_dir: Path, templates: list[tuple[str, re.Pattern]]):
        self.out_dir = Path(out_dir)
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self.templates = templates
        self.secrets: dict[str, set[str]] = {}
        self.records = 0
        self.errors = 0
        self._lock = threading.Lock()
        for old in (SUMMARY_FILE, ROUTES_FILE):  # 上一次的汇总不能配这一次的记录
            (self.out_dir / old).unlink(missing_ok=True)
        self._file = (self.out_dir / RAW_FILE).open("w", encoding="utf-8")

    def _write(self, row: dict) -> None:
        with self._lock:  # 计数和写文件在同一把锁里：整理脚本会核对两者一致
            self._file.write(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n")
            if "capture_error" in row:
                self.errors += 1
            else:
                self.records += 1

    def record(self, request: httpx.Request, response: httpx.Response, stream: bool) -> None:
        path = request.url.path
        if not path.startswith(API_PREFIX):
            return
        test = current_test(os.environ.get("PYTEST_CURRENT_TEST", ""))
        try:
            template = match_template(self.templates, path)
            san = Sanitizer(self.secrets, template)
            san.headers(request.headers)
            san.headers(response.headers)
            if response.history:  # 测试让客户端自动跟随了跳转：这个接口自己的回答是第一跳
                response, stream = response.history[0], False
                san.headers(response.headers)
            ctype = response.headers.get("content-type", "")
            pushed = stream or ctype.startswith(STREAM_TYPE)
            try:
                sent = request.content
            except httpx.RequestNotRead:
                sent = None
            row = {
                "test": test,
                "method": request.method,
                "template": template,
                "path": san.text(path),
                "query": san.query(parse_qsl(urlsplit(str(request.url)).query, keep_blank_values=True)),
                "request": {"内容没有读出（边发边读）": True} if sent is None else _body(san, request.headers.get("content-type", ""), sent),
                "status": response.status_code,
                "stream": pushed,
                "response": None if pushed else _body(san, ctype, response.content),
            }
            self._write(row)
        except Exception as e:  # noqa: BLE001 采集出错不能影响测试
            self._write({"capture_error": type(e).__name__, "test": test, "method": request.method})

    def close(self) -> dict:
        self._file.close()
        text = (self.out_dir / RAW_FILE).read_text(encoding="utf-8")
        for secret, sources in env_secrets().items():
            self.secrets.setdefault(secret, set()).update(sources)
        lines = text.split("\n")
        # 明细只写来源名字和出现在第几行，不写秘密原值
        found = [
            {"来源": sorted(sources), "长度": len(secret), "行": [i + 1 for i, line in enumerate(lines) if leaked(secret, line)][:FOUND_LINES_SHOWN]}
            for secret, sources in sorted(self.secrets.items(), key=lambda kv: sorted(kv[1]))
            if leaked(secret, text)
        ]
        summary = {"records": self.records, "capture_errors": self.errors, "secrets_checked": len(self.secrets), "secrets_found_in_output": len(found), "secrets_found": found}
        (self.out_dir / SUMMARY_FILE).write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return summary


_sinks: list[Capture] = []
_original_send = None


def _send(self, request, *args, **kwargs):
    response = _original_send(self, request, *args, **kwargs)
    if _sinks:
        try:
            _sinks[-1].record(request, response, bool(kwargs.get("stream", False)))
        except Exception:  # noqa: BLE001 同上
            pass
    return response


def install(out_dir: Path, templates: list[tuple[str, re.Pattern]]) -> Capture:
    """开始记录到 out_dir；可以叠加（只有最后开始的那个在收），配对调用 uninstall。"""
    global _original_send
    if not _sinks:
        _original_send = httpx.Client.send
        httpx.Client.send = _send
    cap = Capture(out_dir, templates)
    _sinks.append(cap)
    return cap


def uninstall(cap: Capture) -> dict:
    global _original_send
    _sinks.remove(cap)
    if not _sinks:
        httpx.Client.send = _original_send
        _original_send = None
    return cap.close()


def default_templates() -> list[tuple[str, re.Pattern]]:
    contracts = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "src"
    return load_templates(json.loads((contracts / "openapi.json").read_text(encoding="utf-8")))


def dump_routes(out_dir: Path) -> None:
    """实际注册的路由（方法、路径、是否写进接口定义），供整理脚本和接口定义对照。"""
    from fastapi.routing import iter_route_contexts  # 子路由是嵌套登记的，app.routes 里看不到每一条

    from vco.api.main import create_app

    found = iter_route_contexts(create_app().routes)
    rows = sorted({(m, r.path, bool(getattr(r, "include_in_schema", True))) for r in found if r.path and r.methods for m in r.methods if m not in ("HEAD", "OPTIONS")})
    (Path(out_dir) / ROUTES_FILE).write_text(json.dumps([{"method": m, "path": p, "in_schema": s} for m, p, s in rows], ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def pytest_addoption(parser):
    parser.addoption("--reference-capture", default=None, help="把测试里实际的接口请求和回答记到这个文件夹（PLAN-028-v2-R1）")


def pytest_configure(config):
    out = config.getoption("--reference-capture")
    if out:
        config._vco_reference_capture = install(Path(out), default_templates())


def pytest_unconfigure(config):
    cap = getattr(config, "_vco_reference_capture", None)
    if cap is not None:
        dump_routes(cap.out_dir)
        uninstall(cap)
