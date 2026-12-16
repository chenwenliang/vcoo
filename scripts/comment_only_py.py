"""只改注释核对 · Python 部分（PLAN-028-v2-R1）。由 scripts/comment-only.mjs 调用。

标准输入：[{"file": 名字, "before": 改前文件路径, "after": 改后文件路径}, …]
标准输出：[{"file": 名字, "ok": 是否相同, "reason": 不相同时的原因}, …]
"""

import ast
import json
import sys
from pathlib import Path

DOC_OWNERS = (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)
# 文件里读了说明文字（如打印 __doc__、inspect.getdoc）时，说明文字就是程序内容，不能去掉再比
READS_DOC = ("__doc__", "getdoc", "inspect.")


def _strip_docstrings(tree: ast.AST) -> ast.AST:
    for node in ast.walk(tree):
        if isinstance(node, DOC_OWNERS) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                del node.body[0]
    return tree


def _shape(source: str, keep_docstrings: bool) -> str:
    tree = ast.parse(source)
    return ast.dump(tree if keep_docstrings else _strip_docstrings(tree), include_attributes=False)


def compare(before: str, after: str) -> tuple[bool, str]:
    keep = any(mark in before or mark in after for mark in READS_DOC)
    try:
        old = _shape(before, keep)
    except SyntaxError as e:
        return False, f"改前的文件解析失败：第 {e.lineno} 行"
    try:
        new = _shape(after, keep)
    except SyntaxError as e:
        return False, f"改后的文件解析失败：第 {e.lineno} 行"
    if old == new:
        return True, ""
    return False, "程序结构不同" + ("（这个文件读取了说明文字，说明文字也算程序内容）" if keep else "")


def main() -> int:
    out = []
    for job in json.load(sys.stdin):
        ok, reason = compare(Path(job["before"]).read_text(encoding="utf-8"), Path(job["after"]).read_text(encoding="utf-8"))
        out.append({"file": job["file"], "ok": ok, "reason": reason})
    json.dump(out, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
