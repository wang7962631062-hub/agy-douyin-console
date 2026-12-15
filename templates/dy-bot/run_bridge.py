#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dyonebot 全自动抖音私聊/群聊 ↔ OneBot v11 反向 WebSocket 桥接守护 (dy-bot/run_bridge.py)

功能：
1. 读取 douyin-spider/.env 的 DY_COOKIES 初始化抖音 IM 会话；
2. 订阅 wss://frontier-im.douyin.com/ws/v2 实时接收抖音私聊与群聊消息；
3. 作为标准 OneBot v11 反向 WebSocket 客户端连接 AGY哈基米控制台
   (默认 ws://127.0.0.1:3120/onebot/v11/ws，自动读取本地 accessToken 配置)；
4. 完整兼容私聊 (conversation_type=1) 与群聊 (conversation_type=2) 的文本/图片发送；
5. 自动联动 ~/.gemini/agy-douyin-console/state/social.json：
   - 收到好友私聊/群聊消息时，若开启了自动回复，自动将该 ID 热同步至 AGY哈基米白名单；
   - 若近 2 小时内猫猫主动给对方分享过抖音视频，自动衔接上下文让回复更自然。
"""

import asyncio
import base64
import hashlib
import http.server
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
SPIDER_DIR = ROOT_DIR / "douyin-spider"
ENV_FILE = SPIDER_DIR / ".env"
LOG_DIR = SCRIPT_DIR / "logs"
BRIDGE_LOG = LOG_DIR / "bridge.log"
CACHE_FILE = LOG_DIR / "conv_cache.json"
RECENT_SHARES_FILE = LOG_DIR / "recent_shares.json"
BRIDGE_STATE_FILE = SCRIPT_DIR / "onebot_bridge_state.json"
RISK_GUARD_FILE = SCRIPT_DIR / "group_risk_guard.json"
BRIDGE_CONFIG_FILE = SCRIPT_DIR / "onebot_bridge.config.json"
SHARE_SCRIPT_FILE = SCRIPT_DIR / "share_video.py"
CONSOLE_DATA_DIR = Path.home() / ".gemini" / "agy-douyin-console"
SOCIAL_STATE_FILE = CONSOLE_DATA_DIR / "state" / "social.json"
HAKIMI_DATA_DIR = Path.home() / ".gemini" / "agy-hakimipara"

if str(SPIDER_DIR) not in sys.path:
    sys.path.insert(0, str(SPIDER_DIR))

from dotenv import load_dotenv
import websockets

# 先加载 dy_apis.douyin_api 以规避 DouYin_Spider 内部 builder.auth 循环导入
import dy_apis.douyin_api  # noqa: F401
from builder.auth import DouyinAuth
from builder.header import HeaderBuilder, HeaderType
from builder.proto import ProtoBuilder
from dy_apis.douyin_api import DouyinAPI, protobuf_to_dict
from dy_apis.douyin_recv_msg import DouyinRecvMsg
from static import Live_pb2, Response_pb2
from utils import http_client as dy_requests
from utils.dy_util import generate_a_bogus, splice_url


def log(msg: str, level: str = "INFO") -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] [{level}] {msg}"
    print(line, flush=True)
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        with BRIDGE_LOG.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def load_hakimi_onebot_config() -> tuple[str, str, int]:
    ws_url = (os.environ.get("ONEBOT_WS_URL") or "").strip()
    token = (os.environ.get("ONEBOT_ACCESS_TOKEN") or "").strip()
    port = 3120

    cfg_path = HAKIMI_DATA_DIR / "config.json"
    if cfg_path.exists():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            ob = cfg.get("onebot") or {}
            port = int(cfg.get("consolePort") or cfg.get("port") or 3120)
            rev_path = str(ob.get("reversePath") or "/onebot/v11/ws").strip()
            if not rev_path.startswith("/"):
                rev_path = "/" + rev_path
            if not ws_url:
                ws_url = f"ws://127.0.0.1:{port}{rev_path}"
            if not token:
                token = str(ob.get("accessToken") or "").strip()
        except Exception:
            pass

    if not ws_url:
        ws_url = f"ws://127.0.0.1:{port}/onebot/v11/ws"
    return ws_url, token, port


def read_hakimi_console_token() -> str:
    try:
        cfg_path = HAKIMI_DATA_DIR / "config.json"
        if cfg_path.exists():
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            t = str(cfg.get("consoleToken") or "").strip()
            if t:
                return t
        tok_path = HAKIMI_DATA_DIR / "state" / "console-token"
        if tok_path.exists():
            return tok_path.read_text(encoding="utf-8").strip()
    except Exception:
        pass
    return ""


def read_social_auto_reply_policy(kind: str, target_id: int) -> bool:
    """检查控制台是否允许自动回复该好友/群。"""
    try:
        if not SOCIAL_STATE_FILE.exists():
            return True
        data = json.loads(SOCIAL_STATE_FILE.read_text(encoding="utf-8"))
        contacts = data.get("contacts") or []
        for c in contacts:
            if str(c.get("id")) == str(target_id) and str(c.get("type")) == kind:
                return c.get("allowReply", True) is not False
        cfg = data.get("config") or {}
        if kind == "group":
            return cfg.get("autoReplyGroups", True) is not False
        return cfg.get("autoReplyFriends", True) is not False
    except Exception:
        return True


def ensure_hakimi_whitelisted(kind: str, target_id: int) -> None:
    """
    若开启了自动回复，则将新发现的好友/群 ID 增量热同步至 AGY哈基米控制台白名单：
    优先调用 http://127.0.0.1:<port>/api/whitelist 实现零重启热生效，兜底写入 config.json。
    """
    if not read_social_auto_reply_policy(kind, target_id):
        return
    try:
        _, _, port = load_hakimi_onebot_config()
        cfg_path = HAKIMI_DATA_DIR / "config.json"
        if not cfg_path.exists():
            return
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        allow = cfg.get("allow") or {"private": [], "groups": []}
        key = "groups" if kind == "group" else "private"
        cur_list = list(allow.get(key) or [])
        if any(str(x) == str(target_id) for x in cur_list):
            return
        cur_list.append(int(target_id))
        allow[key] = cur_list

        console_tok = read_hakimi_console_token()
        if console_tok:
            try:
                body = json.dumps({"allow": allow}, ensure_ascii=False).encode("utf-8")
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/whitelist",
                    data=body,
                    headers={
                        "Content-Type": "application/json",
                        "X-Console-Token": console_tok,
                    },
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=3) as resp:
                    if resp.status == 200:
                        log(f"已自动将抖音{'群聊' if kind == 'group' else '好友'} {target_id} 热同步至哈基米回复白名单")
                        return
            except Exception:
                pass

        # 兜底直接原子写 config.json
        cfg["allow"] = allow
        tmp = cfg_path.with_suffix(".tmp.json")
        tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(str(tmp), str(cfg_path))
        log(f"已将抖音{'群聊' if kind == 'group' else '好友'} {target_id} 写入哈基米白名单配置")
    except Exception as exc:
        log(f"自动同步哈基米白名单异常: {exc}", "WARN")


def consume_recent_share_context(kind: str, target_id: int) -> str:
    """若近 2 小时内猫猫刚给该好友/群分享过抖音视频，取出一次轻量上下文提示。"""
    try:
        if not RECENT_SHARES_FILE.exists():
            return ""
        items = json.loads(RECENT_SHARES_FILE.read_text(encoding="utf-8"))
        if not isinstance(items, list) or not items:
            return ""
        now = time.time()
        hit_idx = -1
        for idx, item in enumerate(items):
            if str(item.get("targetId")) != str(target_id):
                continue
            if str(item.get("targetType") or "private") != kind:
                continue
            if item.get("contextConsumed"):
                continue
            at_str = str(item.get("at") or "")
            try:
                from datetime import datetime
                ts = datetime.fromisoformat(at_str.replace("Z", "+00:00")).timestamp()
            except Exception:
                ts = now
            if now - ts <= 7200:
                hit_idx = idx
                break
        if hit_idx < 0:
            return ""
        hit = items[hit_idx]
        hit["contextConsumed"] = True
        tmp = RECENT_SHARES_FILE.with_suffix(".tmp.json")
        tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(RECENT_SHARES_FILE))
        title = str(hit.get("videoTitle") or hit.get("videoUrl") or "").strip()[:60]
        note = str(hit.get("note") or "").strip()[:60]
        extra = f"（你刚附言：{note}）" if note else ""
        return f"\n[系统背景提示：你刚才主动把抖音视频《{title}》分享给了对方{extra}，对方现在可能是在回应这个视频]"
    except Exception:
        return ""


def to_safe_int_id(raw: Any, prefix: str = "id") -> int:
    s = str(raw or "").strip()
    if re.fullmatch(r"\d+", s):
        val = int(s)
        if 0 < val <= 9007199254740991:
            return val
    digest = hashlib.sha256(f"{prefix}:{s}".encode("utf-8")).digest()
    return 100000000000 + (int.from_bytes(digest[:6], "big") % 800000000000)


class ConversationCache:
    """持久化维护抖音会话 ID <-> OneBot user_id / group_id 映射。"""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.users: dict[str, dict[str, Any]] = {}
        self.groups: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(data.get("users"), dict):
                self.users = data["users"]
            if isinstance(data.get("groups"), dict):
                self.groups = data["groups"]
        except Exception:
            pass

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp.json")
            tmp.write_text(
                json.dumps({"users": self.users, "groups": self.groups}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(str(tmp), str(self.path))
        except Exception:
            pass

    def upsert_user(
        self,
        user_id: int,
        *,
        raw_uid: str = "",
        nickname: str = "",
        conversation_id: str = "",
        conversation_short_id: int = 0,
        ticket: str = "",
    ) -> None:
        key = str(user_id)
        with self.lock:
            entry = self.users.get(key, {})
            entry["user_id"] = user_id
            if raw_uid:
                entry["raw_uid"] = raw_uid
            if nickname:
                entry["nickname"] = nickname
            elif not entry.get("nickname"):
                entry["nickname"] = f"抖音用户_{str(user_id)[-6:]}"
            if conversation_id:
                entry["conversation_id"] = conversation_id
            if conversation_short_id:
                entry["conversation_short_id"] = int(conversation_short_id)
            if ticket:
                entry["ticket"] = ticket
            entry["updated_at"] = int(time.time())
            self.users[key] = entry
            self._save()

    def upsert_group(
        self,
        group_id: int,
        *,
        conversation_id: str = "",
        conversation_short_id: int = 0,
        ticket: str = "",
        group_name: str = "",
    ) -> None:
        key = str(group_id)
        with self.lock:
            entry = self.groups.get(key, {})
            entry["group_id"] = group_id
            if conversation_id:
                entry["conversation_id"] = conversation_id
            if conversation_short_id:
                entry["conversation_short_id"] = int(conversation_short_id)
            if ticket:
                entry["ticket"] = ticket
            if group_name:
                entry["group_name"] = group_name
            elif not entry.get("group_name"):
                entry["group_name"] = f"抖音群_{str(group_id)[-6:]}"
            entry["updated_at"] = int(time.time())
            self.groups[key] = entry
            self._save()

    def get_user(self, user_id: int) -> dict[str, Any] | None:
        with self.lock:
            item = self.users.get(str(user_id))
            return dict(item) if item else None

    def get_group(self, group_id: int) -> dict[str, Any] | None:
        with self.lock:
            item = self.groups.get(str(group_id))
            return dict(item) if item else None

    def list_friends(self) -> list[dict[str, Any]]:
        with self.lock:
            return [
                {
                    "user_id": int(v["user_id"]),
                    "nickname": str(v.get("nickname") or f"抖音用户_{k[-6:]}"),
                    "remark": str(v.get("nickname") or ""),
                }
                for k, v in self.users.items()
            ]

    def list_groups(self) -> list[dict[str, Any]]:
        with self.lock:
            return [
                {
                    "group_id": int(v["group_id"]),
                    "group_name": str(v.get("group_name") or f"抖音群_{k[-6:]}"),
                    "member_count": 2,
                    "max_member_count": 500,
                }
                for k, v in self.groups.items()
            ]


def parse_onebot_message_segments(message: Any) -> tuple[str, list[str]]:
    """把 OneBot v11 消息（字符串 CQ 码或段数组）拆成 (纯文本, 图片源列表)。"""
    texts: list[str] = []
    images: list[str] = []

    if isinstance(message, str):
        pos = 0
        for m in re.finditer(r"\[CQ:([a-zA-Z0-9_-]+)(?:,([^\]]*))?\]", message):
            if m.start() > pos:
                texts.append(message[pos:m.start()])
            cq_type = m.group(1)
            raw_args = m.group(2) or ""
            if cq_type == "image":
                kv = dict(
                    part.split("=", 1) for part in raw_args.split(",") if "=" in part
                )
                src = kv.get("file") or kv.get("url") or ""
                if src:
                    images.append(src)
            elif cq_type == "text":
                kv = dict(
                    part.split("=", 1) for part in raw_args.split(",") if "=" in part
                )
                if kv.get("text"):
                    texts.append(kv["text"])
            pos = m.end()
        if pos < len(message):
            texts.append(message[pos:])
    elif isinstance(message, list):
        for seg in message:
            if isinstance(seg, str):
                texts.append(seg)
                continue
            if not isinstance(seg, dict):
                continue
            stype = str(seg.get("type") or "").lower()
            data = seg.get("data") or {}
            if stype == "text":
                t = str(data.get("text") or "")
                if t:
                    texts.append(t)
            elif stype == "image":
                src = str(data.get("file") or data.get("url") or "").strip()
                if src:
                    images.append(src)
            elif stype == "at":
                qq = str(data.get("qq") or "").strip()
                if qq:
                    texts.append(f"@{qq} ")

    return "".join(texts).strip(), images


def materialize_image_to_file(src: str) -> tuple[str, bool]:
    """将 file:// / base64:// / http(s):// / 本地路径 解析为可读本地文件路径，返回 (path, is_temp)。"""
    s = str(src or "").strip()
    if s.startswith("base64://"):
        raw = base64.b64decode(s[len("base64://"):])
        fd, tmp_path = tempfile.mkstemp(prefix="dybot_img_", suffix=".png")
        os.close(fd)
        Path(tmp_path).write_bytes(raw)
        return tmp_path, True
    if s.startswith("file:///"):
        parsed = urllib.parse.urlparse(s)
        local_path = urllib.parse.unquote(parsed.path)
        if os.name == "nt" and local_path.startswith("/") and len(local_path) > 2 and local_path[2] == ":":
            local_path = local_path[1:]
        return local_path, False
    if s.startswith("http://") or s.startswith("https://"):
        fd, tmp_path = tempfile.mkstemp(prefix="dybot_img_", suffix=".jpg")
        os.close(fd)
        req = urllib.request.Request(s, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            Path(tmp_path).write_bytes(resp.read())
        return tmp_path, True
    return s, False


def load_http_api_config() -> tuple[str, int, str]:
    host = "127.0.0.1"
    port = 6701
    token = ""
    try:
        if BRIDGE_CONFIG_FILE.exists():
            cfg = json.loads(BRIDGE_CONFIG_FILE.read_text(encoding="utf-8"))
            ha = cfg.get("http_api") or {}
            host = str(ha.get("host") or host).strip() or "127.0.0.1"
            port = int(ha.get("port") or port)
            token = str(ha.get("access_token") or "").strip()
    except Exception:
        pass
    return host, port, token


def _atomic_write_json(path: Path, data: Any) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    except Exception as exc:
        log(f"原子写入 {path.name} 失败: {exc}", "WARN")


class BridgeStateStore:
    """维护 onebot_bridge_state.json（最近消息与昵称缓存，供控制台读历史与白名单体检使用）。"""

    def __init__(self, path: Path, self_uid: int):
        self.path = path
        self.self_uid = str(self_uid)
        self._lock = threading.Lock()
        self.data: dict[str, Any] = {"self_uid": self.self_uid, "profiles": {}, "messages": []}
        self._load()

    def _load(self) -> None:
        try:
            if self.path.exists():
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    self.data["profiles"] = raw.get("profiles") if isinstance(raw.get("profiles"), dict) else {}
                    self.data["messages"] = raw.get("messages") if isinstance(raw.get("messages"), list) else []
        except Exception:
            pass
        self.data["self_uid"] = self.self_uid
        _atomic_write_json(self.path, self.data)

    def record_message(
        self,
        *,
        conversation_type: int,
        conversation_id: str,
        sender: str,
        sender_nickname: str = "",
        text: str = "",
        msg_id: str = "",
        ts_ms: int | None = None,
    ) -> None:
        with self._lock:
            if sender and sender_nickname:
                self.data["profiles"][str(sender)] = {"nickname": str(sender_nickname)[:60]}
            entry = {
                "id": str(msg_id or int(time.time() * 1000)),
                "server_message_id": str(msg_id or ""),
                "conversation_type": int(conversation_type),
                "conversation_id": str(conversation_id),
                "sender": str(sender),
                "text": str(text or "")[:500],
                "ts": int(ts_ms or time.time() * 1000),
            }
            self.data["messages"].append(entry)
            if len(self.data["messages"]) > 200:
                self.data["messages"] = self.data["messages"][-200:]
            _atomic_write_json(self.path, self.data)

    def get_group_history(self, group_id: int, conv_id: str = "", count: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            msgs = list(self.data.get("messages") or [])
            profiles = dict(self.data.get("profiles") or {})
        gid_str = str(group_id)
        cid_str = str(conv_id or "")
        matched = [
            m for m in msgs
            if int(m.get("conversation_type") or 0) == 2
            and (str(m.get("conversation_id") or "") in (gid_str, cid_str))
        ][-max(1, min(50, int(count or 20))):]
        out = []
        for m in matched:
            sid = str(m.get("sender") or "")
            nick = (profiles.get(sid) or {}).get("nickname") or sid
            out.append({
                "message_id": m.get("id") or m.get("server_message_id") or "",
                "time": int((m.get("ts") or 0) // 1000),
                "raw_message": str(m.get("text") or ""),
                "sender": {"user_id": int(sid) if sid.isdigit() else sid, "nickname": nick},
            })
        return out


class GroupRiskGuard:
    """抖音群聊 7523（仅自己可见）风控熔断器，落盘至 group_risk_guard.json。"""

    def __init__(self, path: Path, cooldown_sec: int = 7200):
        self.path = path
        self.cooldown_sec = max(600, int(cooldown_sec))
        self._lock = threading.Lock()
        self.groups: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self) -> None:
        try:
            if self.path.exists():
                raw = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and isinstance(raw.get("groups"), dict):
                    self.groups = raw["groups"]
        except Exception:
            self.groups = {}

    def _save(self) -> None:
        _atomic_write_json(self.path, {"updated_at": int(time.time()), "groups": self.groups})

    def check_blocked(self, conv_id: str, group_id: int) -> dict[str, Any] | None:
        now = int(time.time())
        gid_s = str(group_id)
        with self._lock:
            self._load()
            for key, item in list(self.groups.items()):
                if key == conv_id or str(item.get("group_id") or "") == gid_s:
                    until = int(item.get("cooldown_until") or 0)
                    if until > now:
                        return item
        return None

    def trip(self, conv_id: str, group_id: int, status_code: str = "7523", reason: str = "", last_text: str = "") -> None:
        now = int(time.time())
        key = conv_id or str(group_id)
        with self._lock:
            prev = self.groups.get(key) or {}
            hits = int(prev.get("hit_count") or 0) + 1
            self.groups[key] = {
                "conversation_id": conv_id or str(group_id),
                "group_id": str(group_id),
                "status_code": str(status_code or "7523"),
                "visible_code": "self_only",
                "reason": reason or "抖音群聊触发 7523 仅自己可见风控，已自动熔断防止续期",
                "triggered_at": now,
                "cooldown_until": now + self.cooldown_sec,
                "hit_count": hits,
                "last_text": str(last_text or "")[:120],
            }
            self._save()
        log(f"🚨 群聊 {group_id} 触发 {status_code} 仅自己可见风控，已自动熔断 {self.cooldown_sec // 60} 分钟！", "WARN")

    def clear(self, group_id: str = "") -> int:
        target = str(group_id or "").strip()
        with self._lock:
            self._load()
            before = len(self.groups)
            if not target:
                self.groups = {}
            else:
                for k in list(self.groups.keys()):
                    item = self.groups.get(k) or {}
                    if k == target or str(item.get("group_id") or "") == target:
                        self.groups.pop(k, None)
            self._save()
            return before - len(self.groups)


def _decode_im_send_body(raw_bytes: bytes) -> dict[str, Any]:
    """用 blackboxprotobuf 解析 Response.body['100'] (send_message_response)，避免被外层 message='OK' 欺骗。"""
    out: dict[str, Any] = {}
    try:
        import blackboxprotobuf  # type: ignore

        msg, _ = blackboxprotobuf.decode_message(raw_bytes)
        body = msg.get("6") if isinstance(msg, dict) else None
        inner = body.get("100") if isinstance(body, dict) else None
        if not isinstance(inner, dict):
            return out
        inner_status = inner.get("3")
        check_code = inner.get("5")
        raw_extra = inner.get("6")
        if isinstance(raw_extra, bytes):
            raw_extra = raw_extra.decode("utf-8", errors="replace")
        extra_obj: dict[str, Any] = {}
        if isinstance(raw_extra, str) and raw_extra.strip().startswith("{"):
            try:
                extra_obj = json.loads(raw_extra)
            except Exception:
                pass
        out = {
            "inner_status": inner_status,
            "check_code": check_code,
            "status_code": extra_obj.get("status_code"),
            "raw_check_code": extra_obj.get("raw_check_code"),
            "tips": str(extra_obj.get("tips") or "").strip(),
            "extra_raw": str(raw_extra or "")[:300],
        }
    except Exception:
        pass
    return out


def detect_risk_7523(resp_json: dict[str, Any]) -> tuple[bool, str, str]:
    """检测抖音 IM 发送回包是否命中 7523 仅自己可见或 8610 风控拦截，返回 (命中, 状态码, 原因)。"""
    try:
        sr = resp_json.get("send_result") if isinstance(resp_json, dict) else None
        if isinstance(sr, dict):
            sc = str(sr.get("status_code") or "").strip()
            tips = str(sr.get("tips") or "").strip()
            if sc == "7523":
                return True, "7523", f"抖音群聊命中 7523 仅自己可见风控{('：' + tips) if tips else ''}"
            if sc == "8610":
                return True, "8610", f"抖音 IM 命中 8610 安全风控拦截（raw_check_code={sr.get('raw_check_code')}）{('：' + tips) if tips else ''}"
        blob = json.dumps(resp_json, ensure_ascii=False)
        if '"7523"' in blob or ": 7523" in blob or ":7523" in blob or "仅自己可见" in blob:
            return True, "7523", "抖音群聊回包命中 7523 仅自己可见风控"
        if '"8610"' in blob or ": 8610" in blob or ":8610" in blob:
            return True, "8610", "抖音 IM 回包命中 8610 安全风控拦截"
    except Exception:
        pass
    return False, "", ""


def send_im_message_with_conv_type(
    auth: DouyinAuth,
    conversation_id: str,
    conversation_short_id: int,
    ticket: str,
    message_type: int,
    content: dict,
    conversation_type: int = 1,
) -> tuple[bool, dict[str, Any]]:
    """兼容私聊 (conversation_type=1) 与群聊 (conversation_type=2) 的抖音 IM 发送。"""
    url = "https://imapi.douyin.com/v1/message/send"
    headers = HeaderBuilder().build(HeaderType.PROTOBUF)
    headers.set_header("referer", "https://www.douyin.com/")
    headers.with_bd("/v1/message/send", auth)
    identity_token, identity_device_id = DouyinAPI.get_identity_security_token(auth)
    request_proto = ProtoBuilder.build_send_message_request(
        auth,
        conversation_id,
        int(conversation_short_id),
        ticket or "",
        content=content,
        message_type=int(message_type),
        identity_security_token=identity_token,
        identity_security_device_id=identity_device_id,
    )
    request_proto.body.send_message_body.conversation_type = int(conversation_type)

    params = {"msToken": auth.msToken}
    params["a_bogus"] = generate_a_bogus(splice_url(params), host="www.douyin.com")
    params["verifyFp"] = auth.cookie["s_v_web_id"]
    params["fp"] = auth.cookie["s_v_web_id"]

    resp = dy_requests.post(
        url,
        params=params,
        headers=headers.get(),
        verify=False,
        cookies=auth.cookie,
        data=request_proto.SerializeToString(),
    )
    response_proto = Response_pb2.Response()
    response_proto.ParseFromString(resp.content)
    resp_json = protobuf_to_dict(response_proto)
    send_result = _decode_im_send_body(resp.content)
    if send_result:
        resp_json["send_result"] = send_result
    inner_status = send_result.get("inner_status") if send_result else None
    sc = str(send_result.get("status_code") or "") if send_result else ""
    outer_ok = resp_json.get("message") == "OK"
    inner_ok = (inner_status in (None, 0)) and (sc not in ("7523", "8610"))
    ok = outer_ok and inner_ok
    if not ok:
        log(f"抖音 IM 发送被拒绝/失败 (conv_type={conversation_type}): status={inner_status} status_code={sc} detail={send_result or resp_json}", "WARN")
    return ok, resp_json


class DouyinOneBotBridge:
    def __init__(self, auth: DouyinAuth, self_uid: int, self_nickname: str):
        self.auth = auth
        self.self_uid = self_uid
        self.self_nickname = self_nickname
        self.cache = ConversationCache(CACHE_FILE)
        self.state_store = BridgeStateStore(BRIDGE_STATE_FILE, self_uid)
        self.risk_guard = GroupRiskGuard(RISK_GUARD_FILE)
        self.loop: asyncio.AbstractEventLoop | None = None
        self.event_queue: asyncio.Queue[dict[str, Any]] | None = None
        self.stop_event = threading.Event()
        self.recv_client: DouyinRecvMsg | None = None
        self._http_server: http.server.ThreadingHTTPServer | None = None
        self._msg_seq = int(time.time()) % 1000000
        self._send_lock = threading.Lock()
        self._last_incoming: dict[str, str] = {}
        self._prefer_browser_private_until: float = 0.0

    def _send_via_persistent_browser_fallback(
        self,
        *,
        target_type: str,
        target_id: int,
        target_name: str,
        text: str = "",
        image_path: str = "",
        use_favorite_sticker: bool = False,
    ) -> bool:
        """协议直发命中 8610 风控时，自动降级调用本机持久化 Edge 网页发送文本/图片（大号 100% 可见）。"""
        try:
            tok_path = CONSOLE_DATA_DIR / "state" / "console-token"
            token = tok_path.read_text(encoding="utf-8").strip() if tok_path.exists() else ""
            if not token:
                return False
            port = 3140
            cfg_path = CONSOLE_DATA_DIR / "config.json"
            if cfg_path.exists():
                try:
                    c = json.loads(cfg_path.read_text(encoding="utf-8"))
                    port = int(c.get("consolePort") or 3140)
                except Exception:
                    pass
            match_text = self._last_incoming.get(f"{target_type}:{target_id}", "")
            resolved_name = target_name or ""
            if (not resolved_name or resolved_name.startswith("抖音用户_") or resolved_name.startswith("抖音群_")):
                try:
                    ss_path = CONSOLE_DATA_DIR / "state" / "social-state.json"
                    if ss_path.exists():
                        ss = json.loads(ss_path.read_text(encoding="utf-8"))
                        note = (ss.get("contactNotes") or {}).get(f"{target_type}:{target_id}") or {}
                        if note.get("nickname"):
                            resolved_name = str(note["nickname"])
                except Exception:
                    pass
            payload = json.dumps({
                "targetType": target_type,
                "targetId": str(target_id),
                "targetName": resolved_name,
                "matchText": match_text,
                "text": text,
                "imagePath": image_path,
                "useFavoriteSticker": bool(use_favorite_sticker),
            }, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/browser/send-im",
                data=payload,
                method="POST",
                headers={
                    "Content-Type": "application/json; charset=utf-8",
                    "X-Console-Token": token,
                },
            )
            with urllib.request.urlopen(req, timeout=35) as resp:
                body = json.loads(resp.read().decode("utf-8", errors="replace"))
                if body.get("ok"):
                    label = text[:50] if text else f"[图片:{body.get('imageSentVia') or 'browser'}]"
                    log(f"✅ 已通过持久化 Edge 网页兜底发送抖音{('群聊' if target_type == 'group' else '私聊')} -> {resolved_name or target_id}: {label}")
                    return True
                log(f"持久化 Edge 网页兜底发送返回失败: {body.get('error')}", "WARN")
        except Exception as exc:
            log(f"持久化 Edge 网页兜底发送异常: {exc}", "WARN")
        return False

    def _next_msg_id(self) -> int:
        self._msg_seq += 1
        return self._msg_seq

    def enqueue_event(self, payload: dict[str, Any]) -> None:
        if self.loop and self.event_queue and not self.stop_event.is_set():
            try:
                self.loop.call_soon_threadsafe(self.event_queue.put_nowait, payload)
            except Exception:
                pass

    def _handle_douyin_pb_message(self, raw_bytes: bytes) -> None:
        try:
            frame = Live_pb2.PushFrame()
            frame.ParseFromString(raw_bytes)
            if frame.payloadType != "pb":
                return
            response = Response_pb2.Response()
            response.ParseFromString(frame.payload)
            notify = response.body.new_message_notify
            msg = notify.message
            if not msg or not msg.content:
                return

            sender_raw = int(getattr(msg, "sender", 0) or 0)
            if sender_raw == 0 or sender_raw == self.self_uid:
                return

            msg_type = int(getattr(msg, "message_type", 0) or 0)
            if msg_type in (50001, 50002, 50003, 1001):
                return

            conv_id = str(getattr(msg, "conversation_id", "") or getattr(notify, "conversation_id", "") or "")
            conv_short_id = int(getattr(msg, "conversation_short_id", 0) or 0)
            conv_type = int(getattr(msg, "conversation_type", 0) or getattr(notify, "conversation_type", 0) or 1)
            server_msg_id = int(getattr(msg, "server_message_id", 0) or 0) or self._next_msg_id()

            try:
                content_obj = json.loads(msg.content)
            except Exception:
                content_obj = {"text": str(msg.content)}

            segments: list[dict[str, Any]] = []
            raw_text = ""
            if msg_type == 7:
                txt = str(content_obj.get("text") or "").strip()
                if not txt:
                    return
                raw_text = txt
                segments.append({"type": "text", "data": {"text": txt}})
            elif msg_type in (5, 27):
                url = ""
                if msg_type == 5:
                    url = ((content_obj.get("url") or {}).get("url_list") or [""])[0]
                else:
                    url = ((content_obj.get("resource_url") or {}).get("origin_url_list") or [""])[0]
                if url:
                    raw_text = f"[CQ:image,url={url}]"
                    segments.append({"type": "image", "data": {"file": url, "url": url}})
                else:
                    raw_text = "[图片]"
                    segments.append({"type": "text", "data": {"text": "[图片]"}})
            elif msg_type == 17:
                url = ((content_obj.get("resource_url") or {}).get("url_list") or [""])[0]
                if url:
                    raw_text = f"[CQ:record,url={url}]"
                    segments.append({"type": "record", "data": {"file": url, "url": url}})
                else:
                    raw_text = "[语音]"
                    segments.append({"type": "text", "data": {"text": "[语音]"}})
            elif msg_type == 8:
                item_id = str(content_obj.get("itemId") or content_obj.get("aweme_id") or "")
                txt = f"[分享抖音视频 https://www.douyin.com/video/{item_id}]" if item_id else "[分享视频]"
                raw_text = txt
                segments.append({"type": "text", "data": {"text": txt}})
            else:
                txt = str(content_obj.get("text") or "").strip()
                if not txt:
                    return
                raw_text = txt
                segments.append({"type": "text", "data": {"text": txt}})

            sender_uid = to_safe_int_id(sender_raw, "dy_user")
            user_entry = self.cache.get_user(sender_uid) or {}
            sender_nick = str(user_entry.get("nickname") or f"抖音用户_{str(sender_uid)[-6:]}")

            is_group = conv_type == 2 or (conv_id.startswith("0:2:") or ":2:" in conv_id)
            if is_group:
                group_id = to_safe_int_id(conv_short_id or conv_id, "dy_group")
                self.cache.upsert_group(
                    group_id,
                    conversation_id=conv_id,
                    conversation_short_id=conv_short_id,
                )
                self.cache.upsert_user(sender_uid, raw_uid=str(sender_raw), nickname=sender_nick)
                ensure_hakimi_whitelisted("group", group_id)

                share_hint = consume_recent_share_context("group", group_id)
                if share_hint:
                    raw_text = raw_text + share_hint
                    segments.append({"type": "text", "data": {"text": share_hint}})

                # 将抖音群聊里的 @自己 转为标准 OneBot [CQ:at]，避免哈基米误当普通消息限频
                ext_mentions = ""
                try:
                    ext_raw = msg_body.get("ext") or {}
                    if isinstance(ext_raw, dict):
                        ext_mentions = str(ext_raw.get("a:mentioned_uids") or ext_raw.get("s:mentioned_users") or "")
                except Exception:
                    pass
                mentioned_self = (
                    (str(self.self_uid) in ext_mentions)
                    or (bool(self.self_nickname) and f"@{self.self_nickname}" in raw_text)
                    or bool(re.search(r"@[^\s\u2005]{1,32}", raw_text) and ("gemini" in raw_text.lower() or "猫" in raw_text))
                )
                if mentioned_self and f"[CQ:at,qq={self.self_uid}]" not in raw_text:
                    segments.insert(0, {"type": "at", "data": {"qq": str(self.self_uid)}})
                    raw_text = f"[CQ:at,qq={self.self_uid}] " + raw_text

                event = {
                    "time": int(time.time()),
                    "self_id": self.self_uid,
                    "post_type": "message",
                    "message_type": "group",
                    "sub_type": "normal",
                    "message_id": server_msg_id,
                    "group_id": group_id,
                    "user_id": sender_uid,
                    "anonymous": None,
                    "message": segments,
                    "raw_message": raw_text,
                    "font": 0,
                    "sender": {
                        "user_id": sender_uid,
                        "nickname": sender_nick,
                        "card": sender_nick,
                        "role": "member",
                    },
                }
                log(f"收到抖音群聊消息 group={group_id} sender={sender_uid}: {raw_text[:80]}")
                self._last_incoming[f"group:{group_id}"] = raw_text[:80]
                self.state_store.record_message(
                    conversation_type=2,
                    conversation_id=str(group_id),
                    sender=str(sender_uid),
                    sender_nickname=sender_nick,
                    text=raw_text,
                    msg_id=str(server_msg_id),
                )
            else:
                self.cache.upsert_user(
                    sender_uid,
                    raw_uid=str(sender_raw),
                    nickname=sender_nick,
                    conversation_id=conv_id,
                    conversation_short_id=conv_short_id,
                )
                ensure_hakimi_whitelisted("private", sender_uid)

                share_hint = consume_recent_share_context("private", sender_uid)
                if share_hint:
                    raw_text = raw_text + share_hint
                    segments.append({"type": "text", "data": {"text": share_hint}})

                event = {
                    "time": int(time.time()),
                    "self_id": self.self_uid,
                    "post_type": "message",
                    "message_type": "private",
                    "sub_type": "friend",
                    "message_id": server_msg_id,
                    "user_id": sender_uid,
                    "message": segments,
                    "raw_message": raw_text,
                    "font": 0,
                    "sender": {
                        "user_id": sender_uid,
                        "nickname": sender_nick,
                    },
                }
                log(f"收到抖音私聊消息 user={sender_uid}: {raw_text[:80]}")
                self._last_incoming[f"private:{sender_uid}"] = raw_text[:80]
                self.state_store.record_message(
                    conversation_type=1,
                    conversation_id=conv_id,
                    sender=str(sender_uid),
                    sender_nickname=sender_nick,
                    text=raw_text,
                    msg_id=str(server_msg_id),
                )

            self.enqueue_event(event)
        except Exception as exc:
            log(f"解析抖音推送消息异常: {exc}", "WARN")

    def start_douyin_listener_thread(self) -> threading.Thread:
        def _worker() -> None:
            while not self.stop_event.is_set():
                try:
                    client = DouyinRecvMsg(self.auth, auto_reconnect=True)
                    orig_on_open = client.on_open

                    def _on_open(ws):
                        orig_on_open(ws)
                        log("抖音 IM WebSocket 已连接 (wss://frontier-im.douyin.com/ws/v2)")

                    def _on_message(ws, message):
                        if isinstance(message, bytes):
                            self._handle_douyin_pb_message(message)

                    def _on_error(ws, error):
                        log(f"抖音 IM WebSocket 错误: {error}", "WARN")
                        client._should_reconnect = True

                    def _on_close(ws, code, msg):
                        log(f"抖音 IM WebSocket 关闭: code={code} msg={msg}", "WARN")
                        if not self.stop_event.is_set():
                            client._should_reconnect = True

                    client.on_open = _on_open
                    client.on_message = _on_message
                    client.on_error = _on_error
                    client.on_close = _on_close
                    self.recv_client = client
                    client.start()
                except Exception as exc:
                    log(f"抖音 IM 监听循环异常: {exc}", "ERROR")
                if not self.stop_event.is_set():
                    time.sleep(5)

        t = threading.Thread(target=_worker, name="douyin-im-listener", daemon=True)
        t.start()
        return t

    def _resolve_private_conv(self, user_id: int) -> tuple[str, int, str]:
        cached = self.cache.get_user(user_id)
        if cached and cached.get("conversation_id") and cached.get("conversation_short_id") and cached.get("ticket"):
            return (
                str(cached["conversation_id"]),
                int(cached["conversation_short_id"]),
                str(cached["ticket"]),
            )
        target_uid = int(cached.get("raw_uid")) if cached and str(cached.get("raw_uid") or "").isdigit() else int(user_id)
        conv_id, conv_short_id, ticket = DouyinAPI.create_conversation(self.auth, target_uid)
        self.cache.upsert_user(
            user_id,
            raw_uid=str(target_uid),
            conversation_id=conv_id,
            conversation_short_id=conv_short_id,
            ticket=ticket,
        )
        return conv_id, conv_short_id, ticket

    def _send_to_conversation_sync(
        self,
        conv_id: str,
        conv_short_id: int,
        ticket: str,
        text: str,
        images: list[str],
        conversation_type: int = 1,
        group_id: int = 0,
        target_id: int = 0,
        target_name: str = "",
    ) -> int:
        if conversation_type == 2 and group_id:
            blocked = self.risk_guard.check_blocked(conv_id, group_id)
            if blocked:
                rem_min = max(1, (int(blocked.get("cooldown_until") or 0) - int(time.time()) + 59) // 60)
                raise RuntimeError(f"群聊 {group_id} 正处于 7523 仅自己可见风控熔断中（剩余约 {rem_min} 分钟），请在控制台确认或手动解除")
        with self._send_lock:
            sent_any = False
            if text:
                t_type = "group" if conversation_type == 2 else "private"
                t_id = group_id if conversation_type == 2 else target_id
                # 私聊若近期已触发 8610/7911 协议拦截，30 分钟内直接走持久化 Edge 网页发，不再反复撞 imapi 招风控
                if conversation_type == 1 and time.time() < self._prefer_browser_private_until:
                    if self._send_via_persistent_browser_fallback(
                        target_type="private",
                        target_id=t_id,
                        target_name=target_name,
                        text=str(text),
                    ):
                        ok = True
                    else:
                        raise RuntimeError("持久化 Edge 网页发送私聊文本失败")
                else:
                    payload = {
                        "aweType": 700,
                        "type": 0,
                        "richTextInfos": [],
                        "text": str(text),
                    }
                    ok, resp_json = send_im_message_with_conv_type(
                        self.auth,
                        conv_id,
                        conv_short_id,
                        ticket,
                        DouyinAPI.IM_TEXT,
                        payload,
                        conversation_type=conversation_type,
                    )
                    is_risk, risk_code, risk_reason = detect_risk_7523(resp_json)
                    if not ok:
                        sr = resp_json.get("send_result") if isinstance(resp_json, dict) else {}
                        sc_str = str((sr or {}).get("status_code") or risk_code or "")
                        if conversation_type == 2 and risk_code == "7523" and group_id:
                            self.risk_guard.trip(conv_id, group_id, status_code=risk_code, reason=risk_reason, last_text=str(text))
                            raise RuntimeError(f"抖音群聊触发 7523 风控熔断：{risk_reason}")
                        # 私聊遇任何协议拒发（8610/7911等），或群聊遇非7523协议拒发，均自动切持久化 Edge 网页兜底
                        if conversation_type == 1 or sc_str in ("8610", "7911"):
                            if conversation_type == 1 and sc_str in ("8610", "7911"):
                                self._prefer_browser_private_until = time.time() + 1800
                            if self._send_via_persistent_browser_fallback(
                                target_type=t_type,
                                target_id=t_id,
                                target_name=target_name,
                                text=str(text),
                            ):
                                ok = True
                        if not ok:
                            if is_risk:
                                raise RuntimeError(f"抖音 IM 触发 {risk_code} 风控拦截：{risk_reason}")
                            raise RuntimeError(f"抖音 IM 发送文本被拒绝：{sr or resp_json}")
                sent_any = True
            for img_src in images:
                local_file, is_temp = materialize_image_to_file(img_src)
                try:
                    t_type = "group" if conversation_type == 2 else "private"
                    t_id = group_id if conversation_type == 2 else target_id

                    def _send_img_via_browser() -> bool:
                        browser_img = local_file
                        converted_tmp = ""
                        if str(local_file).lower().endswith(".webp"):
                            try:
                                from PIL import Image  # type: ignore
                                fd_p, converted_tmp = tempfile.mkstemp(prefix="dybot_img_", suffix=".png")
                                os.close(fd_p)
                                with Image.open(local_file) as im_obj:
                                    im_obj.save(converted_tmp, format="PNG")
                                browser_img = converted_tmp
                            except Exception:
                                converted_tmp = ""
                        try:
                            src_lower = str(img_src or local_file or "").lower()
                            is_self_drawn = any(k in src_lower for k in ("generated", "meme", "codex", "self_image", "self-image", "draw", "artifact"))
                            is_sticker_pool = ("sticker" in src_lower) and (not is_self_drawn)
                            return self._send_via_persistent_browser_fallback(
                                target_type=t_type,
                                target_id=t_id,
                                target_name=target_name,
                                image_path=browser_img,
                                use_favorite_sticker=is_sticker_pool,
                            )
                        finally:
                            if converted_tmp:
                                def _delayed_unlink(p: str) -> None:
                                    time.sleep(30)
                                    try:
                                        os.unlink(p)
                                    except Exception:
                                        pass
                                threading.Thread(target=_delayed_unlink, args=(converted_tmp,), daemon=True).start()

                    if conversation_type == 1 and time.time() < self._prefer_browser_private_until:
                        if not _send_img_via_browser():
                            raise RuntimeError("持久化 Edge 网页发送私聊图片失败")
                    else:
                        from dy_apis.douyin_im_media import DouyinIMMedia
                        img_payload = DouyinIMMedia.upload_image(self.auth, local_file)
                        ok, resp_json = send_im_message_with_conv_type(
                            self.auth,
                            conv_id,
                            conv_short_id,
                            ticket,
                            DouyinAPI.IM_STORY_PICTURE,
                            img_payload,
                            conversation_type=conversation_type,
                        )
                        is_risk, risk_code, risk_reason = detect_risk_7523(resp_json)
                        if not ok:
                            sr = resp_json.get("send_result") if isinstance(resp_json, dict) else {}
                            sc_str = str((sr or {}).get("status_code") or risk_code or "")
                            if conversation_type == 2 and risk_code == "7523" and group_id:
                                self.risk_guard.trip(conv_id, group_id, status_code=risk_code, reason=risk_reason, last_text="[图片]")
                                raise RuntimeError(f"抖音群聊发图触发 7523 风控熔断：{risk_reason}")
                            if conversation_type == 1 or sc_str in ("8610", "7911"):
                                if conversation_type == 1 and sc_str in ("8610", "7911"):
                                    self._prefer_browser_private_until = time.time() + 1800
                                if _send_img_via_browser():
                                    ok = True
                            if not ok:
                                if is_risk:
                                    raise RuntimeError(f"抖音 IM 发图触发 {risk_code} 风控拦截：{risk_reason}")
                                raise RuntimeError(f"抖音 IM 发送图片被拒绝：{sr or resp_json}")
                    sent_any = True
                finally:
                    if is_temp:
                        try:
                            os.unlink(local_file)
                        except Exception:
                            pass
            if not sent_any:
                raise RuntimeError("消息内容为空")
            msg_id = self._next_msg_id()
            self.state_store.record_message(
                conversation_type=conversation_type,
                conversation_id=str(group_id) if (conversation_type == 2 and group_id) else conv_id,
                sender=str(self.self_uid),
                sender_nickname=self.self_nickname,
                text=text or "[图片]",
                msg_id=str(msg_id),
            )
            return msg_id

    async def handle_onebot_action(self, payload: dict[str, Any]) -> dict[str, Any]:
        action = str(payload.get("action") or "").strip()
        params = payload.get("params") or {}
        echo = payload.get("echo")

        def ok(data: Any = None) -> dict[str, Any]:
            resp: dict[str, Any] = {"status": "ok", "retcode": 0, "data": data if data is not None else {}}
            if echo is not None:
                resp["echo"] = echo
            return resp

        def fail(msg: str, retcode: int = 1400) -> dict[str, Any]:
            resp: dict[str, Any] = {"status": "failed", "retcode": retcode, "message": msg, "wording": msg, "data": None}
            if echo is not None:
                resp["echo"] = echo
            return resp

        try:
            if action == "get_login_info":
                return ok({"user_id": self.self_uid, "nickname": self.self_nickname})
            if action == "get_status":
                return ok({"online": True, "good": True})
            if action == "get_version_info":
                return ok({"app_name": "dyonebot", "app_version": "1.1.0", "protocol_version": "v11"})
            if action == "get_friend_list":
                return ok(self.cache.list_friends())
            if action == "get_group_list":
                return ok(self.cache.list_groups())
            if action == "get_stranger_info":
                uid = int(params.get("user_id") or 0)
                u = self.cache.get_user(uid) or {}
                return ok({"user_id": uid, "nickname": u.get("nickname") or f"抖音用户_{str(uid)[-6:]}"})
            if action == "get_group_info":
                gid = int(params.get("group_id") or 0)
                g = self.cache.get_group(gid) or {}
                return ok({
                    "group_id": gid,
                    "group_name": g.get("group_name") or f"抖音群_{str(gid)[-6:]}",
                    "member_count": 2,
                    "max_member_count": 500,
                })
            if action == "get_group_member_list":
                return ok([
                    {"group_id": int(params.get("group_id") or 0), "user_id": self.self_uid, "nickname": self.self_nickname, "card": self.self_nickname, "role": "member"}
                ])
            if action == "get_group_member_info":
                gid = int(params.get("group_id") or 0)
                uid = int(params.get("user_id") or 0)
                u = self.cache.get_user(uid) or {}
                nick = u.get("nickname") or (self.self_nickname if uid == self.self_uid else f"抖音用户_{str(uid)[-6:]}")
                return ok({"group_id": gid, "user_id": uid, "nickname": nick, "card": nick, "role": "member"})

            if action == "get_group_msg_history":
                gid = int(params.get("group_id") or 0)
                count = int(params.get("count") or 20)
                g = self.cache.get_group(gid) or {}
                hist = self.state_store.get_group_history(gid, str(g.get("conversation_id") or ""), count)
                return ok(hist)

            if action == "clear_group_risk_guard":
                gid = str(params.get("group_id") or "").strip()
                cleared = self.risk_guard.clear(gid)
                log(f"已手动解除 7523 群聊风控熔断 (target={gid or 'ALL'}, cleared={cleared})")
                return ok({"cleared": cleared, "group_id": gid})

            if action == "send_share_aweme":
                t_type = "group" if str(params.get("target_type") or "") == "group" else "private"
                t_id = str(params.get("target_id") or "").strip()
                v_url = str(params.get("video_url") or "").strip()
                note = str(params.get("note") or "").strip()
                if not t_id or not v_url or not SHARE_SCRIPT_FILE.exists():
                    return fail("send_share_aweme 参数缺失或 share_video.py 不存在")
                if t_type == "group" and t_id.isdigit():
                    g = self.cache.get_group(int(t_id)) or {}
                    blocked = self.risk_guard.check_blocked(str(g.get("conversation_id") or ""), int(t_id))
                    if blocked:
                        return fail(f"群聊 {t_id} 正处于 7523 风控熔断中，禁止发送视频分享")
                cmd = [sys.executable, str(SHARE_SCRIPT_FILE), "--target-type", t_type, "--target-id", t_id, "--video-url", v_url]
                if note:
                    cmd.extend(["--note", note[:200]])
                proc = await asyncio.to_thread(
                    subprocess.run, cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30
                )
                for line in reversed((proc.stdout or "").splitlines()):
                    line = line.strip()
                    if line.startswith("{") and line.endswith("}"):
                        parsed = json.loads(line)
                        if parsed.get("ok") and parsed.get("mode") == "native_card":
                            return ok({"message_id": self._next_msg_id(), "mode": "native_card"})
                        return fail(parsed.get("error") or "原生视频卡片分享失败")
                return fail((proc.stderr or proc.stdout or "原生视频卡片分享失败")[-200:])

            if action == "send_private_msg":
                uid = int(params.get("user_id") or 0)
                if uid <= 0:
                    return fail("缺少有效 user_id")
                text, images = parse_onebot_message_segments(params.get("message"))
                u_info = self.cache.get_user(uid) or {}
                conv_id, conv_short_id, ticket = await asyncio.to_thread(self._resolve_private_conv, uid)
                msg_id = await asyncio.to_thread(
                    self._send_to_conversation_sync,
                    conv_id,
                    conv_short_id,
                    ticket,
                    text,
                    images,
                    1,
                    0,
                    uid,
                    str(u_info.get("nickname") or ""),
                )
                log(f"已发送抖音私聊 -> user={uid}: {(text or '[图片]')[:60]}")
                return ok({"message_id": msg_id})

            if action == "send_group_msg":
                gid = int(params.get("group_id") or 0)
                g = self.cache.get_group(gid)
                if not g or not g.get("conversation_id"):
                    return fail(f"未找到抖音群 {gid} 的会话映射（请先让群内产生一条消息）")
                text, images = parse_onebot_message_segments(params.get("message"))
                msg_id = await asyncio.to_thread(
                    self._send_to_conversation_sync,
                    str(g["conversation_id"]),
                    int(g.get("conversation_short_id") or 0),
                    str(g.get("ticket") or ""),
                    text,
                    images,
                    2,
                    gid,
                    gid,
                    str(g.get("group_name") or ""),
                )
                log(f"已发送抖音群聊 -> group={gid}: {(text or '[图片]')[:60]}")
                return ok({"message_id": msg_id})

            return ok({})
        except Exception as exc:
            log(f"处理 OneBot 动作 {action} 失败: {exc}", "ERROR")
            return fail(str(exc))

    async def run_onebot_client_loop(self) -> None:
        self.loop = asyncio.get_running_loop()
        self.event_queue = asyncio.Queue()

        backoff = 2
        while not self.stop_event.is_set():
            ws_url, access_token, _ = load_hakimi_onebot_config()
            headers = {
                "X-Self-ID": str(self.self_uid),
                "X-Client-Role": "Universal",
            }
            if access_token:
                headers["Authorization"] = f"Bearer {access_token}"

            try:
                log(f"正在连接 AGY哈基米控制台 OneBot 反向 WS: {ws_url}")
                async with websockets.connect(
                    ws_url,
                    additional_headers=headers,
                    ping_interval=20,
                    ping_timeout=20,
                    max_size=16 * 1024 * 1024,
                ) as ws:
                    backoff = 2
                    log(f"已成功连入 AGY哈基米控制台！(self_id={self.self_uid})")

                    await ws.send(json.dumps({
                        "time": int(time.time()),
                        "self_id": self.self_uid,
                        "post_type": "meta_event",
                        "meta_event_type": "lifecycle",
                        "sub_type": "connect",
                    }, ensure_ascii=False))

                    async def sender_task() -> None:
                        assert self.event_queue is not None
                        while not self.stop_event.is_set():
                            ev = await self.event_queue.get()
                            await ws.send(json.dumps(ev, ensure_ascii=False))

                    async def heartbeat_task() -> None:
                        while not self.stop_event.is_set():
                            await asyncio.sleep(30)
                            await ws.send(json.dumps({
                                "time": int(time.time()),
                                "self_id": self.self_uid,
                                "post_type": "meta_event",
                                "meta_event_type": "heartbeat",
                                "status": {"online": True, "good": True},
                                "interval": 30000,
                            }, ensure_ascii=False))

                    async def receiver_task() -> None:
                        async for raw in ws:
                            try:
                                req = json.loads(raw)
                                if isinstance(req, dict) and req.get("action"):
                                    resp = await self.handle_onebot_action(req)
                                    await ws.send(json.dumps(resp, ensure_ascii=False))
                            except Exception as exc:
                                log(f"处理下行 OneBot 帧异常: {exc}", "WARN")

                    tasks = [
                        asyncio.create_task(sender_task()),
                        asyncio.create_task(heartbeat_task()),
                        asyncio.create_task(receiver_task()),
                    ]
                    done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    for t in pending:
                        t.cancel()
                    for t in done:
                        exc = t.exception()
                        if exc:
                            raise exc
            except asyncio.CancelledError:
                break
            except Exception as exc:
                log(f"OneBot 反向 WS 连接断开或未就绪: {exc}，{backoff} 秒后重试...", "WARN")
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 20)

    def start_http_api_thread(self) -> threading.Thread | None:
        host, port, expected_token = load_http_api_config()
        bridge_ref = self

        class _OneBotHttpHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _dispatch(self, action: str, params: dict[str, Any]) -> None:
                if expected_token:
                    auth_h = str(self.headers.get("Authorization") or "").strip()
                    if auth_h != f"Bearer {expected_token}":
                        self._send_json({"status": "failed", "retcode": 1403, "msg": "unauthorized"}, 403)
                        return
                if not bridge_ref.loop:
                    self._send_json({"status": "failed", "retcode": 1503, "msg": "bridge loop not ready"}, 503)
                    return
                try:
                    fut = asyncio.run_coroutine_threadsafe(
                        bridge_ref.handle_onebot_action({"action": action, "params": params}),
                        bridge_ref.loop,
                    )
                    resp = fut.result(timeout=25)
                    self._send_json(resp, 200)
                except Exception as exc:
                    self._send_json({"status": "failed", "retcode": 1500, "msg": str(exc)}, 500)

            def do_GET(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                action = parsed.path.strip("/").split("/")[-1]
                qs = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items() if v}
                self._dispatch(action, qs)

            def do_POST(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                action = parsed.path.strip("/").split("/")[-1]
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(min(length, 512 * 1024)) if length > 0 else b"{}"
                try:
                    params = json.loads(body.decode("utf-8")) if body else {}
                    if not isinstance(params, dict):
                        params = {}
                except Exception:
                    params = {}
                self._dispatch(action, params)

        try:
            srv = http.server.ThreadingHTTPServer((host, port), _OneBotHttpHandler)
            self._http_server = srv
            log(f"本地 OneBot HTTP API 已监听 http://{host}:{port}")
        except Exception as exc:
            log(f"启动本地 OneBot HTTP API ({host}:{port}) 失败（将继续仅使用反向 WS）: {exc}", "WARN")
            return None

        t = threading.Thread(target=srv.serve_forever, name="dyonebot-http-api", daemon=True)
        t.start()
        return t

    def stop(self) -> None:
        self.stop_event.set()
        if self._http_server:
            try:
                self._http_server.shutdown()
            except Exception:
                pass
        if self.recv_client:
            try:
                self.recv_client.stop()
            except Exception:
                pass


def main() -> int:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    load_dotenv(dotenv_path=str(ENV_FILE), override=True)
    cookies = (os.getenv("DY_COOKIES") or "").strip()
    if not cookies:
        log("未在 douyin-spider/.env 中找到 DY_COOKIES，请先扫码或粘贴 Cookie 登录。", "ERROR")
        return 1

    log("正在初始化抖音认证会话...")
    try:
        auth = DouyinAuth.from_cookie(cookies, bootstrap_creator=False)
    except Exception as exc:
        log(f"初始化 DouyinAuth 失败: {exc}", "ERROR")
        return 1

    self_uid = 0
    try:
        self_uid = int(DouyinAPI.get_my_uid(auth) or 0)
    except Exception as exc:
        log(f"获取当前抖音 UID 失败，将使用 Cookie 衍生 ID 兜底: {exc}", "WARN")

    if self_uid <= 0:
        seed = (auth.cookie or {}).get("uid_tt") or (auth.cookie or {}).get("sessionid") or "douyin_bot"
        self_uid = to_safe_int_id(seed, "dy_self")

    self_nickname = os.getenv("DYBOT_NICKNAME") or f"抖音猫猫({str(self_uid)[-4:]})"
    log(f"抖音会话初始化完成: self_uid={self_uid}, nickname={self_nickname}")

    bridge = DouyinOneBotBridge(auth, self_uid, self_nickname)

    def _on_signal(*_args):
        log("收到停止信号，正在关闭抖音聊天桥...")
        bridge.stop()

    try:
        signal.signal(signal.SIGTERM, _on_signal)
        signal.signal(signal.SIGINT, _on_signal)
    except Exception:
        pass

    bridge.start_douyin_listener_thread()
    bridge.start_http_api_thread()

    try:
        asyncio.run(bridge.run_onebot_client_loop())
    except KeyboardInterrupt:
        bridge.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
