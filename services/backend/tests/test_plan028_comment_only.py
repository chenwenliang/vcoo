"""只改注释核对 · Python 部分（PLAN-028-v2-R1 T3）。"""

import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "comment_only_py.py"
_spec = importlib.util.spec_from_file_location("comment_only_py", SCRIPT)
tool = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tool)

BEFORE = '''"""模块说明。"""
import os  # 用到环境变量


class A:
    """类说明。"""

    limit: int = 3  # 上限

    def run(self, n: int) -> str:
        """方法说明。

        多行。
        """
        # 先判断
        if n > self.limit:  # 超了
            return "too # many"
        return os.sep


async def go():
    """异步方法说明。"""
    return 1
'''

CLEANED = '''import os


class A:
    limit: int = 3

    def run(self, n: int) -> str:
        if n > self.limit:
            return "too # many"
        return os.sep


async def go():
    return 1
'''


def test_only_comments_and_docstrings_removed_is_same():
    assert tool.compare(BEFORE, CLEANED) == (True, "")
    assert tool.compare(BEFORE, BEFORE) == (True, "")


@pytest.mark.parametrize(
    "old, new",
    [
        ("n > self.limit", "n >= self.limit"),
        ('"too # many"', '"too"'),
        ("limit: int = 3", "limit: int = 4"),
        ("limit: int = 3", "limit: float = 3"),
        ("def run(self, n: int) -> str:", "def run(self, n: int, m: int = 0) -> str:"),
        ("import os\n", "import os\nimport sys\n"),
        ("        return os.sep\n", ""),
        ("async def go():", "def go():"),
        ("        return os.sep\n", '        "不在开头的字符串不是说明文字"\n        return os.sep\n'),
    ],
)
def test_any_code_change_is_different(old, new):
    assert old in CLEANED
    ok, reason = tool.compare(BEFORE, CLEANED.replace(old, new))
    assert not ok and reason == "程序结构不同"


def test_docstring_only_body_needs_a_statement():
    before = 'def f():\n    """只有说明。"""\n'
    assert tool.compare(before, "def f():\n    pass\n") == (False, "程序结构不同")


def test_changed_but_not_removed_docstring_is_same():
    assert tool.compare('def f():\n    """旧说明。"""\n    return 1\n', 'def f():\n    """新说明。"""\n    return 1\n') == (True, "")


def test_docstring_counts_as_code_when_file_reads_doc():
    before = '"""用法：……"""\nimport sys\nprint(__doc__, file=sys.stderr)\n'
    assert tool.compare(before, before.replace("用法：……", "用法"))[0] is False
    assert tool.compare(before, "import sys\nprint(__doc__, file=sys.stderr)\n")[0] is False
    assert tool.compare(before, before.replace("print(", "# 打印用法\nprint(")) == (True, "")


def test_syntax_error_is_different():
    assert tool.compare(CLEANED, CLEANED.replace("class A:", "class A")) == (False, "改后的文件解析失败：第 4 行")
    assert tool.compare("def (:\n", CLEANED)[0] is False


def test_command_line_reads_jobs_and_reports_each(tmp_path):
    (tmp_path / "a0.py").write_text(BEFORE, encoding="utf-8")
    (tmp_path / "a1.py").write_text(CLEANED, encoding="utf-8")
    (tmp_path / "b1.py").write_text(CLEANED.replace("return 1", "return 2"), encoding="utf-8")
    jobs = [
        {"file": "pkg/a.py", "before": str(tmp_path / "a0.py"), "after": str(tmp_path / "a1.py")},
        {"file": "pkg/b.py", "before": str(tmp_path / "a0.py"), "after": str(tmp_path / "b1.py")},
    ]
    done = subprocess.run([sys.executable, str(SCRIPT)], input=json.dumps(jobs), capture_output=True, text=True, check=True)
    assert json.loads(done.stdout) == [{"file": "pkg/a.py", "ok": True, "reason": ""}, {"file": "pkg/b.py", "ok": False, "reason": "程序结构不同"}]


def test_docstring_counts_as_code_when_file_uses_inspect():
    before = 'import inspect\n\n\ndef f():\n    """说明。"""\n    return 1\n\n\nHELP = inspect.getdoc(f)\n'
    assert tool.compare(before, before.replace('    """说明。"""\n', ""))[0] is False
    assert tool.compare(before, before.replace("return 1", "return 1  # 一")) == (True, "")
