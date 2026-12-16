"""说明书覆盖检查 · 代码这一边（PLAN-028-v2-R10）。由 scripts/reference-check.mjs 调用；用法见 docs/reference/README.md。

  python reference_code_py.py full [代码根目录]   按现在的代码列出接口、错误码登记表，并扫描代码（要后端环境）
  python reference_code_py.py scan <代码根目录>   只扫描代码，不导入后端（测试用）

代码根目录下要有 vco/（默认 services/backend）。标准输出一份 JSON；扫描只列事实，合不合格由 reference-check.mjs 判断。
"""

from __future__ import annotations

import ast
import itertools
import json
import os
import re
import sys
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1] / "services" / "backend"
PACKAGE = "vco"
# 不算业务接口的路由：FastAPI 自己的接口定义
EXCLUDED_ROUTES = frozenset({("GET", "/api/v1/openapi.json")})

# 发事件：只有 vco.app.jobs.emit 往事件表里写；事件名是第 3 个参数（参数名 type_）
EMIT_MODULE = "vco.app.jobs"
EMIT_NAME = "emit"
EMIT_ARG = (2, "type_")
EVENT_ROW = "JobEvent"  # 事件表的一行，只许在 emit 里新建
EVENT_TABLE = "job_events"  # 事件表：写死的 SQL 往里插入、改写也不许
EVENT_LINE = re.compile(r"(?:^|\n)event:")  # 推送连接的一条消息，只许 format_event 拼
# 事件名可以写成“字典[…]”的字典：名字 → 定义它的文件（相对 vco/）
EVENT_DICTS = {"TERMINAL_EVENT": "domain/jobs.py"}
# 不经 emit、直接拼出事件的函数（返回 [(序号, 事件名, 内容), …]）
DIRECT_EVENT_FUNCS = (("app/jobs.py", "gone_events"),)
# 推送连接写一条消息：format_event(序号, 名字, 内容)
STREAM_WRITER = "format_event"
STREAM_ARG = (1, "type_")

# 错误码写出来的几种样子（哪种写法要登记在哪几组见 reference-check.mjs 的 CODE_GROUPS）
ERROR_CLASSES = {"AppError": "AppError", "CallError": "CallError"}  # 类("码")；子类里 super().__init__("码")。CallError 的码会写进用量记录
ERROR_BODY = "error_body"  # HTTP 错误回答 error_body("码", …)
JOB_CODE_KW = "error_code"  # error_code="码"、x.error_code = "码"：任务错误码
ANY_CODE_KW = "error"  # error="码"：任一组
QUERY_MARK = re.compile(r"[?&]error=")  # 跳转地址里的 ?error=码 / &error=码：普通错误码
QUERY_PREFIX = re.compile(r"(?:^|[?&])error=$")  # 拼地址时 error= 后面接变量
PAYLOAD_CODE_KEYS = ("code", "error_code")  # 事件、推送消息内容里写码的键（emit 第 4 个参数、format_event 第 3 个参数、gone_events 的内容）
EMIT_PAYLOAD = (3, "payload")
STREAM_PAYLOAD = (2, "payload")

# 已知清单里流进任务错误码的码从哪里来：这些地方写死的码也要登记在任务组（2026-11-23 R10 独立审查中-1）。
#   ("return", 文件, 函数)：函数返回的码；返回 f"…{名字}…" 时按 SOURCE_EXPAND 展开（调用方写死传的取值也要在里面）
#   ("set", 文件, 名字)：模块里写死的码的集合（如 res.error in BLOCKING 时才写进任务）
#   ("arg", 函数名, (位置, 参数名))：所有调用这个函数时传的码
#   ("assign", 文件, 函数, 变量)：函数里给这个变量赋的值（写死的码，或调用 "return" 来源的函数）
JOB_CODE_SOURCES = (
    ("return", "worker/ready.py", "profile_ready"),
    ("set", "worker/human.py", "BLOCKING"),
    ("arg", "block_jobs_using_profile", (3, "code")),
    ("assign", "worker/engine.py", "_ready_profile", "reason"),
    ("assign", "worker/human.py", "profile_for", "reason"),
    ("assign", "worker/main.py", "probe_step", "reason"),
)
SOURCE_EXPAND = {("worker/ready.py", "profile_ready"): ((3, "purpose"), {"purpose": ("asr", "translation")})}

# 代码里写出来了、却没登记的码（已登记问题）：等用户决定的，决定登记后从这里删掉；用户决定不登记的留在这里，每次提醒（码不在代码里了、或已登记，检查会提醒删）
KNOWN_UNREGISTERED_CODES = {
    ("CallError", "model.refused"): "ISS-232：模型拒答，只写进用量记录；用户 2026-11-24 决定不登记（见 errors.md 3.4）",
}

# 用变量传错误码、事件名的已知地方：(写法, 文件, 所在函数, 写的是什么) → (处数, 码从哪里来)。
# 清单外出现新的变量写法，检查判不合格：核实码从哪里来、确认都已登记后再加进来（2026-11-23 按代码逐处核实）。
KNOWN_VARIABLE_CODES = {
    ("AppError", "app/admin.py", "refuse", "code"): (1, "调用方传写死的码；AppError 新建时会核对是否登记"),
    ("AppError", "app/auth.py", "_limited", "code"): (1, "调用方传写死的码（如 auth.register_limited）；AppError 会核对"),
    ("AppError", "app/login_attempts.py", "Attempt.failed", "self.locked_code"): (1, "begin() 的 locked_code：auth.login_locked、admin.login_locked；AppError 会核对"),
    ("AppError", "app/login_attempts.py", "Attempt.failed", "bad_code"): (1, "调用方传写死的码；AppError 会核对"),
    ("AppError", "app/login_attempts.py", "begin", "locked_code"): (1, "同上"),
    ("error_code=", "app/jobs.py", "block_jobs_using_profile", "code"): (1, "调用方传的码（来源见 JOB_CODE_SOURCES）"),
    ("error_code=", "app/profiles.py", "test_profile", "a.error"): (1, "测试连接的用量记录，不是任务错误码：值是 Attempt.error，即 CallError 的码（CallError(\"码\") 都扫描；model.refused 没登记，见 KNOWN_UNREGISTERED_CODES）"),
    ("error_code=", "worker/audio.py", "record_asr_usage", "a.error"): (1, "用量记录，同上"),
    ("error_code=", "worker/audio.py", "apply_asr", "res.error"): (1, "只在 res.error in human.BLOCKING 时（来源见 JOB_CODE_SOURCES）"),
    ("error_code=", "worker/engine.py", "_ready_profile", "reason"): (1, "profile_ready 的返回值或写死的 model.unexpected_redirect（来源见 JOB_CODE_SOURCES）"),
    ("error_code=", "worker/human.py", "apply_punct", "res.error"): (1, "只在 res.error in BLOCKING 时"),
    ("error_code=", "worker/human.py", "profile_for", "reason"): (1, "profile_ready 的返回值（来源见 JOB_CODE_SOURCES）"),
    ("error_code=", "worker/human.py", "record_usage", "a.error"): (1, "用量记录，同 test_profile"),
    ("error_code=", "worker/human.py", "apply", "res.error"): (1, "只在 res.error in BLOCKING 时"),
    ("error_code=", "worker/main.py", "probe_step", "reason"): (1, "profile_ready 的返回值（来源见 JOB_CODE_SOURCES）"),
    ("error=", "adapters/http_call.py", "_answered", "err.code"): (1, "map_status 给的 CallError 的码（CallError(\"码\") 都扫描）"),
    ("?error=", "api/main.py", "google_start", "e.code"): (1, "接住的 AppError 的码，新建时已核对"),
    ("?error=", "api/main.py", "google_callback", "e.code"): (1, "同上（? 或 & 在变量 sep 里）"),
    ("error_body", "api/main.py", "create_app.app_error", "e.code"): (1, "接住的 AppError 的码，新建时已核对（errors.py AppError.__init__）"),
    ("error_code=", "app/jobs.py", "transition", "error_code"): (1, "transition 的参数：调用方写的 error_code= 都已扫描"),
    ("事件内容", "app/jobs.py", "transition", "job.error_code"): (2, "transition 刚设好的任务错误码（同上）"),
}
KNOWN_VARIABLE_EVENTS = {
    ("format_event", "api/sse.py", "event_stream", "type_"): (1, "转发事件表里已存的事件（都经 emit）和 gone_events 拼出的两条"),
}


# ---------------- 扫描 ----------------


def _qualname(stack: list[ast.AST]) -> str:
    names = [n.name for n in stack if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
    return ".".join(names) or "<模块>"


def _call_name(func: ast.AST) -> str | None:
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return None


def _arg(call: ast.Call, pos: int, kw: str) -> ast.AST | None:
    for k in call.keywords:
        if k.arg == kw:
            return k.value
    if len(call.args) > pos and not any(isinstance(a, ast.Starred) for a in call.args[: pos + 1]):
        return call.args[pos]
    return None


def _strings(node: ast.AST) -> list[str] | None:
    """写死的文字，或“条件 ? 文字 A : 文字 B”；别的写法返回 None。"""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, ast.IfExp):
        a, b = _strings(node.body), _strings(node.orelse)
        return a + b if a is not None and b is not None else None
    return None


def _is_none(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and node.value is None


def _module_of(rel: str) -> str:
    parts = [PACKAGE, *rel[:-3].split("/")]
    return ".".join(parts[:-1] if parts[-1] == "__init__" else parts)


def _absolute(rel: str, node: ast.ImportFrom) -> str:
    if not node.level:
        return node.module or ""
    pkg = _module_of(rel).split(".")
    if not rel.endswith("__init__.py"):
        pkg = pkg[:-1]
    base = pkg[: len(pkg) - (node.level - 1)]
    return ".".join([*base, *([node.module] if node.module else [])])


def _local_names(fn: ast.AST) -> set[str]:
    """函数自己这一层绑定的名字（参数、赋值、里面定义的函数和类），不进更里层的函数。
    函数里的导入不算：导入的若是 emit，要照样认出来（文件里所有的导入在 FileScan 开头一起看）。"""
    names: set[str] = set()
    a = fn.args
    for arg in [*a.posonlyargs, *a.args, *a.kwonlyargs, *([a.vararg] if a.vararg else []), *([a.kwarg] if a.kwarg else [])]:
        names.add(arg.arg)
    todo = list(fn.body)
    while todo:
        node = todo.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
            todo.extend(node.decorator_list)
            continue
        if isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            continue
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            names.add(node.id)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            names.difference_update(node.names)
        todo.extend(ast.iter_child_nodes(node))
    return names


EMIT_FULL = f"{EMIT_MODULE}.{EMIT_NAME}"


class FileScan(ast.NodeVisitor):
    def __init__(self, rel: str, tree: ast.Module, out: dict):
        self.rel, self.out, self.stack = rel, out, []
        self.locals: list[set[str]] = []
        # 导入绑定的名字 → 指向的完整路径（import a.b 绑定 a → a；from a import b as c 绑定 c → a.b）；emit 所在文件里 emit 指向自己
        self.aliases: dict[str, str] = {EMIT_NAME: EMIT_FULL} if _module_of(rel) == EMIT_MODULE else {}
        self.error_subclasses: dict[str, str] = {}  # 错误类的子类 → 它的码算哪种写法
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                mod = _absolute(rel, node)
                for x in node.names:
                    if x.name == "*" and EMIT_FULL.startswith(f"{mod}."):
                        self.problem(node, f"from {mod} import *：认不出 {EMIT_NAME} 指向哪里")
                    elif x.name != "*":
                        self.aliases[x.asname or x.name] = f"{mod}.{x.name}"
            elif isinstance(node, ast.Import):
                for x in node.names:
                    if x.asname:
                        self.aliases[x.asname] = x.name
                    else:
                        top = x.name.split(".")[0]
                        self.aliases[top] = top
            elif isinstance(node, ast.ClassDef):
                form = next((ERROR_CLASSES[_call_name(b)] for b in node.bases if _call_name(b) in ERROR_CLASSES), None)
                if form:
                    self.error_subclasses[node.name] = form

    # ----- 记录 -----
    def problem(self, node: ast.AST, message: str) -> None:
        self.out["problems"].append({"file": self.rel, "line": getattr(node, "lineno", 0), "message": message})

    def code(self, node: ast.AST, form: str, value: ast.AST | None) -> None:
        found = _strings(value) if value is not None else None
        if found is not None:
            for c in found:
                self.out["codes"].append({"form": form, "code": c, "file": self.rel, "line": node.lineno})
            return
        expr = ast.unparse(value) if value is not None else "（没有写）"
        self.out["variable_codes"].append({"form": form, "file": self.rel, "function": _qualname(self.stack), "expr": expr, "line": node.lineno})

    def event(self, node: ast.AST, name_node: ast.AST | None, via: str) -> None:
        if name_node is None:
            return self.problem(node, f"{via} 没写事件名")
        names = _strings(name_node)
        if names is not None:
            for n in names:
                self.out["events"].append({"name": n, "file": self.rel, "line": node.lineno, "via": via})
            return None
        if isinstance(name_node, ast.Subscript) and isinstance(name_node.value, ast.Name) and name_node.value.id in EVENT_DICTS:
            key = _strings(name_node.slice)
            self.out["event_dict_uses"].append({"dict": name_node.value.id, "keys": key, "file": self.rel, "line": node.lineno, "via": via})
            return None
        return self.problem(node, f"{via} 的事件名写成 {ast.unparse(name_node)}：认不出是哪个事件（只认写死的文字或 {'、'.join(EVENT_DICTS)}[…]）")

    # ----- 作用域 -----
    def _visit_scope(self, node: ast.AST) -> None:
        self.stack.append(node)
        is_fn = isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        if is_fn:
            self.locals.append(_local_names(node))
        self.generic_visit(node)
        if is_fn:
            self.locals.pop()
        self.stack.pop()

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = _visit_scope

    def _shadowed(self, name: str) -> bool:
        return any(name in s for s in self.locals)

    def _resolve(self, node: ast.AST) -> str | None:
        """名字或“名字.属性.属性”按导入展开成完整路径；不是导入来的（或被函数里的同名变量盖住）返回 None。"""
        if isinstance(node, ast.Name):
            return None if self._shadowed(node.id) else self.aliases.get(node.id)
        if isinstance(node, ast.Attribute):
            base = self._resolve(node.value)
            return f"{base}.{node.attr}" if base else None
        return None

    def _is_emit(self, func: ast.AST) -> bool:
        return self._resolve(func) == EMIT_FULL

    def _in_emit(self) -> bool:
        return _module_of(self.rel) == EMIT_MODULE and _qualname(self.stack) == EMIT_NAME

    # ----- 访问 -----
    def visit_Name(self, node: ast.Name) -> None:
        # emit 被当成值传来传去：认不出事件名
        if isinstance(node.ctx, ast.Load) and self._is_emit(node) and not getattr(node, "_vco_called", False):
            self.problem(node, f"{node.id}（{EMIT_FULL}）没有直接调用，而是当作值使用：认不出事件名")

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if isinstance(node.ctx, ast.Load) and self._is_emit(node) and not getattr(node, "_vco_called", False):
            self.problem(node, f"{ast.unparse(node)} 没有直接调用，而是当作值使用：认不出事件名")
        if node.attr in ("insert", "update") and EVENT_ROW in ast.unparse(node.value) and not self._in_emit():
            self.problem(node, f"{ast.unparse(node)}：往事件表里直接写，事件只许经 {EMIT_NAME} 写进事件表")
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        func, name = node.func, _call_name(node.func)
        if self._is_emit(func):
            func._vco_called = True
            self.event(node, _arg(node, *EMIT_ARG), "emit")
            self.payload(node, _arg(node, *EMIT_PAYLOAD))
        if not self._in_emit():
            if name == EVENT_ROW:
                self.problem(node, f"{EVENT_ROW}(…) 出现在 {EMIT_FULL} 以外：事件只许经 {EMIT_NAME} 写进事件表")
            elif name in ("insert", "update") and any(EVENT_ROW in ast.unparse(a) for a in node.args):
                self.problem(node, f"{ast.unparse(node.func)}({EVENT_ROW} …)：往事件表里直接写，事件只许经 {EMIT_NAME} 写进事件表")
        if name == STREAM_WRITER:
            arg = _arg(node, *STREAM_ARG)
            names = _strings(arg) if arg is not None else None
            if names is not None:
                for n in names:
                    self.out["stream_names"].append({"name": n, "file": self.rel, "line": node.lineno})
            else:
                self.out["variable_events"].append({"form": STREAM_WRITER, "file": self.rel, "function": _qualname(self.stack), "expr": ast.unparse(arg) if arg is not None else "（没有写）", "line": node.lineno})
            self.payload(node, _arg(node, *STREAM_PAYLOAD))
        if name in ERROR_CLASSES:
            self.code(node, ERROR_CLASSES[name], _arg(node, 0, "code"))
        elif (form := self._super_init_of_error(func)) is not None:
            self.code(node, form, _arg(node, 0, "code"))
        if name == ERROR_BODY:
            self.code(node, ERROR_BODY, _arg(node, 0, "code"))
        if name == "setattr" and len(node.args) == 3 and isinstance(node.args[1], ast.Constant) and node.args[1].value == JOB_CODE_KW:
            self.code(node, "error_code=", node.args[2])
        for k in node.keywords:
            if k.arg == JOB_CODE_KW and not _is_none(k.value):
                self.code(node, "error_code=", k.value)
            elif k.arg == ANY_CODE_KW and not _is_none(k.value):
                self.code(node, "error=", k.value)
        self.generic_visit(node)

    def payload(self, node: ast.AST, value: ast.AST | None) -> None:
        """事件、推送消息内容里写死的字典：键是 code / error_code 的值算写出来的码（内容是变量的不追）。"""
        if not isinstance(value, ast.Dict):
            return
        for k, v in zip(value.keys, value.values):
            if isinstance(k, ast.Constant) and k.value in PAYLOAD_CODE_KEYS and not _is_none(v):
                self.code(node, "事件内容", v)
            elif isinstance(v, ast.Dict):
                self.payload(node, v)

    def _super_init_of_error(self, func: ast.AST) -> str | None:
        """错误类子类里的 super().__init__(码, …)：返回码算哪种写法。"""
        cls = next((n for n in reversed(self.stack) if isinstance(n, ast.ClassDef)), None)
        if (
            cls is not None
            and cls.name in self.error_subclasses
            and isinstance(func, ast.Attribute)
            and func.attr == "__init__"
            and isinstance(func.value, ast.Call)
            and _call_name(func.value.func) == "super"
        ):
            return self.error_subclasses[cls.name]
        return None

    def _assigned(self, node: ast.AST, target: ast.AST, value: ast.AST | None) -> None:
        if isinstance(target, ast.Attribute) and target.attr == JOB_CODE_KW:
            if value is None:
                self.code(node, "error_code=", None)
            elif not _is_none(value):
                self.code(node, "error_code=", value)
        elif isinstance(target, (ast.Tuple, ast.List)):
            pair = isinstance(value, (ast.Tuple, ast.List)) and len(value.elts) == len(target.elts)
            for i, t in enumerate(target.elts):
                self._assigned(node, t, value.elts[i] if pair else None)

    def visit_Assign(self, node: ast.Assign) -> None:
        for t in node.targets:
            self._assigned(node, t, node.value)
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if node.value is not None:
            self._assigned(node, node.target, node.value)
        self.generic_visit(node)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        self._assigned(node, node.target, None)
        self.generic_visit(node)

    def visit_Constant(self, node: ast.Constant) -> None:
        if not isinstance(node.value, str):
            return
        text = node.value
        if not getattr(node, "_vco_prefix", False):
            for m in QUERY_MARK.finditer(text):
                code = re.split(r"[&#]", text[m.end() :])[0]
                if code:
                    self.out["codes"].append({"form": "?error=", "code": code, "file": self.rel, "line": node.lineno})
            if QUERY_PREFIX.search(text):
                self.problem(node, f"{text!r}：error= 后面接的码认不出（只认写死的、f\"…error={{变量}}\"、\"…error=\" + 变量）")
        if EVENT_LINE.search(text) and _qualname(self.stack) != STREAM_WRITER:
            self.problem(node, f"{text[:40]!r}：直接写推送消息的 event: 行，只许经 {STREAM_WRITER} 拼")
        if re.search(rf"(?i)\b(?:insert\s+into|update)\s+{EVENT_TABLE}\b", text):
            self.problem(node, f"写死的 SQL 往事件表 {EVENT_TABLE} 里写，事件只许经 {EMIT_NAME} 写进事件表")

    def _query_var(self, node: ast.AST, expr: ast.AST) -> None:
        self.out["variable_codes"].append({"form": "?error=", "file": self.rel, "function": _qualname(self.stack), "expr": ast.unparse(expr), "line": node.lineno})

    def visit_JoinedStr(self, node: ast.JoinedStr) -> None:
        values = node.values
        for i, v in enumerate(values):
            if isinstance(v, ast.Constant) and isinstance(v.value, str) and QUERY_PREFIX.search(v.value):
                v._vco_prefix = True
                if i + 1 < len(values) and isinstance(values[i + 1], ast.FormattedValue):
                    self._query_var(node, values[i + 1].value)
                else:
                    self.problem(node, f"{ast.unparse(node)}：error= 后面接的码认不出")
        self.generic_visit(node)

    def visit_BinOp(self, node: ast.BinOp) -> None:
        left = node.left
        if isinstance(node.op, ast.Add) and isinstance(left, ast.Constant) and isinstance(left.value, str) and QUERY_PREFIX.search(left.value):
            left._vco_prefix = True
            self._query_var(node, node.right)
        self.generic_visit(node)


def _event_dict(root: Path, name: str, rel: str, out: dict) -> dict[str, str]:
    path = root / PACKAGE / rel
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (OSError, SyntaxError) as e:
        out["problems"].append({"file": rel, "line": 0, "message": f"读不出事件字典 {name}：{e}"})
        return {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
            d = node.value
            if isinstance(d, ast.Dict) and all(isinstance(k, ast.Constant) and isinstance(v, ast.Constant) and isinstance(v.value, str) for k, v in zip(d.keys, d.values)):
                return {k.value: v.value for k, v in zip(d.keys, d.values)}
            out["problems"].append({"file": rel, "line": node.lineno, "message": f"事件字典 {name} 不是写死的“文字: 文字”：认不出事件名"})
            return {}
    out["problems"].append({"file": rel, "line": 0, "message": f"找不到事件字典 {name}（改了名或挪了地方时同步改 scripts/reference_code_py.py 的 EVENT_DICTS）"})
    return {}


def _direct_events(root: Path, rel: str, func: str, out: dict) -> None:
    path = root / PACKAGE / rel
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (OSError, SyntaxError) as e:
        out["problems"].append({"file": rel, "line": 0, "message": f"读不出 {func}：{e}"})
        return
    fn = next((n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == func), None)
    if fn is None:
        out["problems"].append({"file": rel, "line": 0, "message": f"找不到直接拼出事件的函数 {func}（改了名或删了时同步改 scripts/reference_code_py.py 的 DIRECT_EVENT_FUNCS）"})
        return
    scan = FileScan(rel, tree, out)
    returns = [n for n in ast.walk(fn) if isinstance(n, ast.Return)]
    if not returns:
        out["problems"].append({"file": rel, "line": fn.lineno, "message": f"{func} 没有 return：认不出拼出了哪些事件"})
    for r in returns:
        if not isinstance(r.value, (ast.List, ast.Tuple)) or not all(isinstance(e, (ast.Tuple, ast.List)) and len(e.elts) >= 2 for e in r.value.elts):
            out["problems"].append({"file": rel, "line": r.lineno, "message": f"{func} 返回的不是 [(序号, 事件名, 内容), …] 这种写死的列表：认不出拼出了哪些事件"})
            continue
        for e in r.value.elts:
            scan.event(e, e.elts[1], func)
            if len(e.elts) >= 3:
                scan.payload(e, e.elts[2])


def _find_func(tree: ast.Module | None, name: str) -> ast.FunctionDef | ast.AsyncFunctionDef | None:
    if tree is None:
        return None
    return next((n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name), None)


def _calls(trees: dict[str, ast.Module], func: str):
    for rel, tree in trees.items():
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and _call_name(node.func) == func:
                yield rel, node


def _job_sources(trees: dict[str, ast.Module], out: dict) -> None:
    """JOB_CODE_SOURCES 里写死的码记成“任务码来源”（要登记在任务组）；认不出的写法、找不到的来源判不合格。"""

    def code(rel: str, line: int, c: str, via: str) -> None:
        out["codes"].append({"form": "任务码来源", "code": c, "file": rel, "line": line, "via": via})

    def problem(rel: str, line: int, message: str) -> None:
        out["problems"].append({"file": rel, "line": line, "message": message})

    returners = {s[2] for s in JOB_CODE_SOURCES if s[0] == "return"}
    for spec in JOB_CODE_SOURCES:
        kind = spec[0]
        if kind == "return":
            _, rel, func = spec
            fn = _find_func(trees.get(rel), func)
            if fn is None:
                problem(rel, 0, f"找不到任务错误码的来源 {func}（改了名或挪了地方时同步改 scripts/reference_code_py.py 的 JOB_CODE_SOURCES）")
                continue
            argspec, expand = SOURCE_EXPAND.get((rel, func), (None, {}))
            for r in (n for n in ast.walk(fn) if isinstance(n, ast.Return)):
                v = r.value
                if v is None or _is_none(v):
                    continue
                found = _strings(v)
                if found is not None:
                    for c in found:
                        code(rel, r.lineno, c, f"{func} 的返回值")
                    continue
                parts = v.values if isinstance(v, ast.JoinedStr) else None
                names = [p.value.id for p in parts or [] if isinstance(p, ast.FormattedValue) and isinstance(p.value, ast.Name) and p.conversion == -1 and p.format_spec is None]
                if parts is None or len(names) != sum(isinstance(p, ast.FormattedValue) for p in parts) or any(n not in expand for n in names):
                    problem(rel, r.lineno, f"{func} 返回 {ast.unparse(v)}：认不出是哪些码（只认写死的码、None、按 SOURCE_EXPAND 展开的 f\"…{{名字}}…\"）")
                    continue
                for combo in itertools.product(*(expand[n] for n in names)):
                    vals = iter(combo)
                    code(rel, r.lineno, "".join(p.value if isinstance(p, ast.Constant) else next(vals) for p in parts), f"{func} 的返回值")
            if argspec is not None:
                pos, kw = argspec
                for rel2, call in _calls(trees, func):
                    a = _arg(call, pos, kw)
                    for x in (_strings(a) if a is not None else None) or []:
                        if x not in expand.get(kw, ()):
                            problem(rel2, call.lineno, f"调用 {func} 时 {kw} 传了 {x!r}，不在 SOURCE_EXPAND 写的取值里：它返回的码没有核对")
        elif kind == "set":
            _, rel, name = spec
            tree = trees.get(rel)
            node = next((n for n in (tree.body if tree else []) if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in n.targets)), None)
            if node is None:
                problem(rel, 0, f"找不到任务错误码的来源 {name}（改了名或挪了地方时同步改 JOB_CODE_SOURCES）")
                continue
            v = node.value
            if isinstance(v, ast.Call) and _call_name(v.func) in ("frozenset", "set", "tuple") and len(v.args) == 1 and not v.keywords:
                v = v.args[0]
            if isinstance(v, (ast.Set, ast.List, ast.Tuple)) and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in v.elts):
                for e in v.elts:
                    code(rel, node.lineno, e.value, f"{name} 里的码")
            else:
                problem(rel, node.lineno, f"{name} 不是写死的码的集合：认不出是哪些码")
        elif kind == "arg":
            _, func, (pos, kw) = spec
            calls = list(_calls(trees, func))
            if not calls:
                problem("", 0, f"找不到调用 {func} 的地方（改了名时同步改 JOB_CODE_SOURCES）")
            for rel2, call in calls:
                a = _arg(call, pos, kw)
                found = _strings(a) if a is not None else None
                if found is None:
                    problem(rel2, call.lineno, f"调用 {func} 时传的码写成 {ast.unparse(a) if a is not None else '（没有写）'}：认不出（只认写死的码）")
                for c in found or []:
                    code(rel2, call.lineno, c, f"调用 {func} 时传的码")
        elif kind == "assign":
            _, rel, func, var = spec
            fn = _find_func(trees.get(rel), func)
            if fn is None:
                problem(rel, 0, f"找不到任务错误码的来源 {func}（改了名或挪了地方时同步改 JOB_CODE_SOURCES）")
                continue
            if var in {a.arg for a in [*fn.args.posonlyargs, *fn.args.args, *fn.args.kwonlyargs]}:
                problem(rel, fn.lineno, f"{func} 的 {var} 是参数：码从调用方来，认不出")
            for n in ast.walk(fn):
                if isinstance(n, (ast.Assign, ast.AnnAssign, ast.AugAssign, ast.NamedExpr)):
                    targets = n.targets if isinstance(n, ast.Assign) else [n.target]
                    hit = any(var in {x.id for x in ast.walk(t) if isinstance(x, ast.Name)} for t in targets)
                    if not hit:
                        continue
                    v = n.value
                    if not any(isinstance(t, ast.Name) for t in targets) or isinstance(n, ast.AugAssign) or v is None:
                        problem(rel, n.lineno, f"{func} 里给 {var} 赋值的写法认不出：{ast.unparse(n)}")
                    elif (found := _strings(v)) is not None:
                        for c in found:
                            code(rel, n.lineno, c, f"{func} 里给 {var} 赋的码")
                    elif not _is_none(v) and not (isinstance(v, ast.Call) and _call_name(v.func) in returners):
                        problem(rel, n.lineno, f"{func} 里 {var} = {ast.unparse(v)}：认不出是哪些码（只认写死的码、None、调用 {'、'.join(sorted(returners))}）")


def scan(root: Path) -> dict:
    out: dict = {"codes": [], "variable_codes": [], "events": [], "event_dict_uses": [], "stream_names": [], "variable_events": [], "problems": []}
    base = root / PACKAGE
    if not base.is_dir():
        raise SystemExit(f"代码根目录下没有 {PACKAGE}/：{root}")
    trees: dict[str, ast.Module] = {}
    for path in sorted(base.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        rel = path.relative_to(base).as_posix()
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        except (SyntaxError, UnicodeDecodeError) as e:
            out["problems"].append({"file": rel, "line": getattr(e, "lineno", 0) or 0, "message": f"解析失败：{e}"})
            continue
        trees[rel] = tree
        FileScan(rel, tree, out).visit(tree)
    _job_sources(trees, out)
    out["known_unregistered"] = [{"form": f, "code": c, "note": n} for (f, c), n in KNOWN_UNREGISTERED_CODES.items()]
    for rel, func in DIRECT_EVENT_FUNCS:
        _direct_events(root, rel, func, out)
    dicts = {name: _event_dict(root, name, rel, out) for name, rel in EVENT_DICTS.items()}
    for use in out.pop("event_dict_uses"):
        values = dicts.get(use["dict"], {})
        keys = use["keys"] if use["keys"] is not None else list(values)
        for k in keys:
            if k not in values:
                out["problems"].append({"file": use["file"], "line": use["line"], "message": f"{use['dict']}[{k!r}] 在字典里没有"})
                continue
            out["events"].append({"name": values[k], "file": use["file"], "line": use["line"], "via": f"{use['via']} · {use['dict']}"})
    _mark_known(out, "variable_codes", KNOWN_VARIABLE_CODES, "known_codes_missing")
    _mark_known(out, "variable_events", KNOWN_VARIABLE_EVENTS, "known_events_missing")
    return out


def _mark_known(out: dict, key: str, known: dict, missing_key: str) -> None:
    seen: dict[tuple, int] = {}
    for v in out[key]:
        k = (v["form"], v["file"], v["function"], v["expr"])
        seen[k] = seen.get(k, 0) + 1
    for v in out[key]:
        k = (v["form"], v["file"], v["function"], v["expr"])
        v["known"] = k in known and known[k][0] == seen[k]
        if v["known"]:
            v["note"] = known[k][1]
        elif k in known:
            v["note"] = f"已知清单里写的是 {known[k][0]} 处，现在有 {seen[k]} 处"
    out[missing_key] = [{"form": k[0], "file": k[1], "function": k[2], "expr": k[3]} for k in known if k not in seen]


# ---------------- 后端登记的内容 ----------------


def registered(root: Path) -> dict:
    os.environ["VCO_ENV"] = "test"  # 和导出契约一样按测试环境：开发用的两个接口也登记
    os.environ.setdefault("VCO_TOKEN_SECRET", "reference-check-only-reference-check-only")
    os.environ.setdefault("VCO_MASTER_KEYS", "1:" + "a" * 43 + "=")
    sys.path[:0] = [str(root), str(BACKEND)]
    from tests.reference_capture import dump_routes  # R1 的工具：子路由是嵌套登记的，要用它才列得全

    from vco.domain.jobs import JOB_ERROR_CODES
    from vco.errors import ADMIN_ERROR_CODES, ERROR_CODES

    with tempfile.TemporaryDirectory() as tmp:
        dump_routes(Path(tmp))
        routes_all = json.loads((Path(tmp) / "routes.json").read_text(encoding="utf-8"))
    routes = sorted({f"{r['method']} {r['path']}" for r in routes_all if (r["method"], r["path"]) not in EXCLUDED_ROUTES})
    return {
        "routes_all": routes_all,
        "routes": routes,
        "excluded_routes": sorted(f"{m} {p}" for m, p in EXCLUDED_ROUTES),
        "errors": {"normal": sorted(ERROR_CODES), "admin": sorted(ADMIN_ERROR_CODES), "job": list(JOB_ERROR_CODES)},
    }


def main(argv: list[str]) -> int:
    if not argv or argv[0] not in ("full", "scan") or (argv[0] == "scan" and len(argv) != 2) or len(argv) > 2:
        print(__doc__, file=sys.stderr)
        return 2
    root = Path(argv[1]).resolve() if len(argv) == 2 else BACKEND
    result = {"code_root": str(root)}
    if argv[0] == "full":
        result.update(registered(root))
    result.update(scan(root))
    json.dump(result, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
