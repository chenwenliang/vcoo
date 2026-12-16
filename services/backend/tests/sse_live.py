"""真实 HTTP 服务器上的推送测试共用（PLAN-015-v1-B3，R-P2-28）。

测试默认用正式的心跳（15 秒）：实时推送的测试要求事件在 LIVE_LIMIT_S 内到达，只有数据库通知真的叫醒了推送才做得到；
没有通知时要等到下一次心跳才补读，测试会失败。需要靠心跳的测试（退出登录后断开、通知丢了靠心跳补读）单独调短。
"""

from __future__ import annotations

import contextlib
import socket
import threading
import time

import uvicorn

from vco.config import get_settings

LIVE_LIMIT_S = 3.0  # 实时推送应在这段时间内收齐：远短于正式心跳
SHORT_HEARTBEAT_S = 0.5  # 专门检验心跳的测试用


def assert_real_heartbeat() -> None:
    """实时推送测试的前提：心跳比 LIVE_LIMIT_S 长得多，否则靠心跳补读也能在时限内收齐，测不出通知坏了。"""
    hb = get_settings().sse_heartbeat_s
    assert hb >= 3 * LIVE_LIMIT_S, f"心跳 {hb} 秒太短，实时推送测试会被掩盖"


def _wait(cond, timeout: float, what: str) -> None:
    end = time.time() + timeout
    while not cond():
        if time.time() > end:
            raise AssertionError(f"{timeout} 秒内没有等到：{what}")
        time.sleep(0.02)


@contextlib.contextmanager
def live_server(app, *, needs_notifier: bool = True):
    """在随机端口启动真实服务器，返回地址；needs_notifier 时等到推送的通知监听连上。"""
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    th = threading.Thread(target=server.run, daemon=True)
    th.start()
    try:
        _wait(lambda: server.started, 10, "服务器启动")
        if needs_notifier:
            _wait(lambda: app.state.notifier.connected, 10, "推送的通知监听连上")
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        th.join(timeout=5)


def wait_subscribed(app, job_id: str) -> None:
    """等到推送连接已订阅这个任务（之后写入的事件靠通知叫醒），不靠睡眠猜。"""
    _wait(lambda: job_id in app.state.notifier.subs, 5, f"推送连接订阅任务 {job_id}")
