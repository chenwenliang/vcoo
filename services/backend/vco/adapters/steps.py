"""说明书：docs/reference/modules.md 1.2（改这里时同步更新）。规则写成生成器，同步、异步两种方式共用一份（ISS-181 S1）。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Generator
from typing import Any, TypeVar

R = TypeVar("R")
Steps = Generator[Any, Any, R]


def drive(steps: Steps[R], do: Callable[[Any], Any]) -> R:
    try:
        todo = next(steps)
        while True:
            try:
                got = do(todo)
            except Exception as e:  # noqa: BLE001 —— 送回步骤，由步骤决定
                todo = steps.throw(e)
            else:
                todo = steps.send(got)
    except StopIteration as stop:
        return stop.value


async def adrive(steps: Steps[R], do: Callable[[Any], Awaitable[Any]]) -> R:
    try:
        todo = next(steps)
        while True:
            try:
                got = await do(todo)
            except Exception as e:  # noqa: BLE001
                todo = steps.throw(e)
            else:
                todo = steps.send(got)
    except StopIteration as stop:
        return stop.value
