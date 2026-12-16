"""说明书：docs/reference/modules.md 1.15（改这里时同步更新）。编号不是授权依据：所有对象接口仍检查所有者或授权（需求 9）。"""

import base64
import secrets


def new_id(prefix: str) -> str:
    raw = base64.b32encode(secrets.token_bytes(15)).decode().lower()
    return f"{prefix}_{raw}"
