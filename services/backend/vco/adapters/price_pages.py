"""说明书：docs/reference/api-admin-ops.md 7.6 `POST /admin/prices/fetch`（改这里时同步更新）。

读法按 2026-10-22 实测的页面写法（F18.5 Plan 第一节），每家一段固定读法，不用模型猜；页面改版、找不到表格时这一家算“没取到”，不会乱填。
"""

from __future__ import annotations

import html as htmllib
import json
import re
import time
from dataclasses import dataclass
from datetime import date, datetime
from urllib.parse import urljoin, urlsplit

import httpx

USER_AGENT = "Mozilla/5.0 (compatible; VCO-price-check/1.0)"
MAX_REDIRECTS = 3


class PageError(Exception):
    """这一家没读到：打不开、超时、太大、跳到别的网站，或页面上找不到价格表格（可能改版了）。"""


@dataclass(frozen=True)
class Wanted:
    key: str  # 调用方用来对应结果（价格编号）
    purpose: str
    model: str
    page_name: str | None  # 官网上的写法与模型名不同时


@dataclass(frozen=True)
class Reading:
    usd_in: float | None = None
    usd_out: float | None = None
    usd_minute: float | None = None
    next_start: date | None = None  # 官网另写了“某日起”的新价格（Google）
    next_in: float | None = None
    next_out: float | None = None


# ---------------- 取页面 ----------------


def fetch(url: str, timeout_s: float, max_bytes: int, transport: httpx.BaseTransport | None = None) -> str:
    """安全：只跟随同一网站、同样协议的跳转（https 不会被降成 http）。"""
    start = urlsplit(url)
    deadline = time.monotonic() + timeout_s

    def left() -> float:
        r = deadline - time.monotonic()
        if r <= 0:
            raise PageError("timeout")
        return r

    try:
        with httpx.Client(timeout=timeout_s, follow_redirects=False, headers={"user-agent": USER_AGENT, "accept": "text/html"}, transport=transport) as c:
            for _ in range(MAX_REDIRECTS + 1):
                with c.stream("GET", url, timeout=left()) as r:
                    if r.is_redirect:
                        nxt = urljoin(url, r.headers.get("location", ""))
                        to = urlsplit(nxt)
                        if to.hostname != start.hostname or to.scheme != start.scheme:
                            raise PageError("redirect_elsewhere")
                        url = nxt
                        continue
                    if r.status_code != 200:
                        raise PageError(f"status_{r.status_code}")
                    buf = bytearray()
                    for chunk in r.iter_bytes():
                        buf += chunk
                        if len(buf) > max_bytes:
                            raise PageError("too_large")
                        left()
                    return buf.decode(r.encoding or "utf-8", errors="replace")
            raise PageError("too_many_redirects")
    except httpx.HTTPError as e:
        raise PageError(type(e).__name__) from e


# ---------------- 读法 ----------------


def _text(page: str) -> str:
    t = re.sub(r"<(script|style|svg)\b[\s\S]*?</\1>", " ", page, flags=re.I)
    t = htmllib.unescape(re.sub(r"<[^>]+>", " ", t))
    return re.sub(r"\s+", " ", t)


def _num(x) -> float | None:
    if isinstance(x, bool):
        return None
    if isinstance(x, (int, float)):
        return float(x)
    if isinstance(x, str) and re.fullmatch(r"\d+(\.\d+)?", x.strip()):
        return float(x)
    return None


def _astro(v):
    """OpenAI 页面组件数据的写法：[0, 值] 是普通值，[1, [...]] 是列表，字典的每个值同样包一层。"""
    if not (isinstance(v, list) and len(v) == 2 and isinstance(v[0], int)):
        return v
    kind, data = v
    if kind == 1 and isinstance(data, list):
        return [_astro(x) for x in data]
    if isinstance(data, dict):
        return {k: _astro(x) for k, x in data.items()}
    return data


def _islands(page: str) -> list[tuple[str, dict]]:
    out = []
    for tag in re.findall(r"<astro-island\b[^>]*>", page):
        ce = re.search(r'component-export="([^"]+)"', tag)
        pm = re.search(r'\sprops="([^"]*)"', tag)
        if not ce or not pm:
            continue
        try:
            props = json.loads(htmllib.unescape(pm.group(1)))
        except ValueError:
            continue
        if isinstance(props, dict):
            out.append((ce.group(1), {k: _astro(x) for k, x in props.items()}))
    return out


def read_openai(page: str, wanted: list[Wanted]) -> dict[str, Reading]:
    """翻译：第一张“标准价”文字 token 表（tier = standard、不分模型组），每行 [名称, 输入, 缓存输入, (缓存写入,) 输出]；
    名称后面带“(<272K context length)”这类说明的按括号前的名字。识别：分组价格表里该模型那一组的“$x / minute”。"""
    islands = _islands(page)
    std = next((p for c, p in islands if c == "TextTokenPricingTables" and p.get("tier") == "standard" and not p.get("modelGroup")), None)
    if std is None or not isinstance(std.get("rows"), list):
        raise PageError("no_standard_table")
    text_rows: dict[str, tuple[float | None, float | None]] = {}
    for row in std["rows"]:
        if isinstance(row, list) and len(row) >= 4 and isinstance(row[0], str):
            name = row[0].split(" (")[0].strip().lower()
            text_rows.setdefault(name, (_num(row[1]), _num(row[-1])))
    minute: dict[str, float] = {}
    for c, p in islands:
        if c != "GroupedPricingTable":
            continue
        for g in p.get("groups") or []:
            if not isinstance(g, dict) or not isinstance(g.get("model"), str):
                continue
            for row in g.get("rows") or []:
                cell = row[-1] if isinstance(row, list) and row else None
                m = re.search(r"\$(\d+(?:\.\d+)?)\s*/\s*minute", cell) if isinstance(cell, str) else None
                if m:
                    minute.setdefault(g["model"].strip().lower(), float(m.group(1)))
                    break
    out: dict[str, Reading] = {}
    for w in wanted:
        name = (w.page_name or w.model).strip().lower()
        if w.purpose == "translate" and name in text_rows:
            i, o = text_rows[name]
            if i is not None and o is not None:
                out[w.key] = Reading(usd_in=i, usd_out=o)
        elif w.purpose == "asr" and name in minute:
            out[w.key] = Reading(usd_minute=minute[name])
    return out


_DATE = r"([A-Z][a-z]+ \d{1,2}, \d{4})"


def _date(s: str) -> date | None:
    try:
        return datetime.strptime(s, "%B %d, %Y").date()
    except ValueError:
        return None


def read_google(page: str, wanted: list[Wanted]) -> dict[str, Reading]:
    """文字里每个模型一节：“模型名 Try it in Google AI Studio … Standard … Input price Free of charge $0.30 … Output price … $2.50 … Batch …”。
    写了“$0.75 through December 31, 2026. $1.50 starting January 1, 2027.”的，把“starting”那一个记为已排定的新价格。"""
    t = _text(page)
    if "per 1M tokens in USD" not in t:
        raise PageError("no_price_table")
    out: dict[str, Reading] = {}
    for w in wanted:
        if w.purpose != "translate":
            continue
        name = w.page_name or w.model
        m = re.search(re.escape(name) + r"(?![\w.-]) Try it in Google AI Studio", t)
        if not m:
            continue
        # 这一节到下一个模型的标题为止（不能读到下一个模型的价格；审查中-1）
        nxt = t.find(" Try it in Google AI Studio", m.end())
        sec = t[m.end() : nxt if nxt > 0 else m.end() + 3000]
        std = sec.find(" Standard ")
        end = sec.find(" Batch ", std + 1)
        if std < 0:
            continue
        sec = sec[std : end if end > 0 else None]
        inp = re.search(r"Input price (?:Free of charge|Not available) \$(\d+(?:\.\d+)?)", sec)
        outp = re.search(r"Output price \(including thinking tokens\) (?:Free of charge|Not available) \$(\d+(?:\.\d+)?)", sec)
        if not inp or not outp:
            continue
        r = {"usd_in": float(inp.group(1)), "usd_out": float(outp.group(1))}
        ni = re.search(r"Input price [^$]*\$[\d.]+ through [^$]*\$(\d+(?:\.\d+)?) starting " + _DATE, sec)
        no = re.search(r"Output price [^$]*\$[\d.]+ through [^$]*\$(\d+(?:\.\d+)?) starting " + _DATE, sec)
        if ni and no and ni.group(2) == no.group(2) and _date(ni.group(2)):
            r.update(next_start=_date(ni.group(2)), next_in=float(ni.group(1)), next_out=float(no.group(1)))
        out[w.key] = Reading(**r)
    return out


def anthropic_name(model: str) -> str:
    """claude-sonnet-5-5 → Claude Sonnet 5.5；claude-opus-5 → Claude Opus 5（官网表格里的写法）。"""
    parts = re.sub(r"^claude-", "", model.strip().lower()).split("-")
    words = [p.capitalize() for p in parts if not p.isdigit()]
    nums = [p for p in parts if p.isdigit()]
    return " ".join(["Claude", *words] + ([".".join(nums)] if nums else []))


def read_anthropic(page: str, wanted: list[Wanted]) -> dict[str, Reading]:
    """只读“Model pricing”那张表（到“Additional notes”为止；后面的批量价、快速模式等表价格不同，不能拿来用）。
    每行：“Claude Sonnet 5.5 说明 $2 / MTok $10 / MTok …”（前两个是输入、输出）。"""
    t = _text(page)
    start = t.find("Model pricing")
    end = t.find("Additional notes", start + 1) if start >= 0 else -1
    if end < 0 or "/ MTok" not in t[start:end]:
        raise PageError("no_price_table")
    t = t[start:end]
    out: dict[str, Reading] = {}
    for w in wanted:
        if w.purpose != "translate":
            continue
        name = w.page_name or anthropic_name(w.model)
        for m in re.finditer(re.escape(name) + r"(?![\d.])", t):
            # 只在这一行里读：名字到第一个价格之间不能跨到下一个“Claude …”
            r = re.match(r"(?:(?!Claude )[^$]){0,160}\$(\d+(?:\.\d+)?) / MTok[^$]{0,60}\$(\d+(?:\.\d+)?) / MTok", t[m.end() :])
            if r:
                out[w.key] = Reading(usd_in=float(r.group(1)), usd_out=float(r.group(2)))
                break
    return out


def read_groq(page: str, wanted: list[Wanted]) -> dict[str, Reading]:
    """识别页表格：“Model Cost Per Hour … whisper-large-v3-turbo $0.04 …”；按每小时价格除以 60 记为每分钟。"""
    t = _text(page)
    at = t.find("Cost Per Hour")
    if at < 0:
        raise PageError("no_price_table")
    t = t[at:]
    out: dict[str, Reading] = {}
    for w in wanted:
        if w.purpose != "asr":
            continue
        m = re.search(r"(?<![\w.-])" + re.escape(w.page_name or w.model) + r" \$(\d+(?:\.\d+)?)", t)
        if m:
            out[w.key] = Reading(usd_minute=float(m.group(1)) / 60)
    return out


# 键是价格表里登记的服务商名称
READERS = {"OpenAI": read_openai, "Google": read_google, "Anthropic": read_anthropic, "Groq": read_groq}
