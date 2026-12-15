#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dyonebot 抖音好友一键拉取与用户解析脚本 (dy-bot/friends_sync.py)

支持两种模式：
1. --action sync：拉取当前登录账号的关注/互关好友列表（返回真实 uid、昵称、抖音号、是否互关），
   并顺便将真实昵称回填到 dy-bot/logs/conv_cache.json；
2. --action resolve --query <抖音号 / 主页链接 / 分享口令 / 昵称>：
   将人类可读的抖音号、主页 URL、短链口令或昵称解析为真实 uid 与昵称。
"""

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
SPIDER_DIR = ROOT_DIR / "douyin-spider"
ENV_FILE = SPIDER_DIR / ".env"
CACHE_FILE = SCRIPT_DIR / "logs" / "conv_cache.json"

if str(SPIDER_DIR) not in sys.path:
    sys.path.insert(0, str(SPIDER_DIR))

from dotenv import load_dotenv

import dy_apis.douyin_api  # noqa: F401
from builder.auth import DouyinAuth
from dy_apis.douyin_api import DouyinAPI
from utils import http_client as dy_requests


def emit(payload: dict, code: int = 0) -> int:
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    return code


def load_cache() -> dict:
    if not CACHE_FILE.exists():
        return {"users": {}, "groups": {}}
    try:
        return json.loads(CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {"users": {}, "groups": {}}


def save_cache(cache: dict) -> None:
    try:
        CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = CACHE_FILE.with_suffix(".tmp.json")
        tmp.write_text(json.dumps(cache, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(CACHE_FILE))
    except Exception:
        pass


def normalize_user_record(u: dict) -> dict | None:
    if not isinstance(u, dict):
        return None
    uid = str(u.get("uid") or u.get("user_id") or "").strip()
    if not re.fullmatch(r"\d{3,24}", uid):
        return None
    nickname = str(u.get("nickname") or "").strip() or f"抖音好友_{uid[-6:]}"
    dyid = str(u.get("unique_id") or u.get("short_id") or "").strip()
    follow_status = int(u.get("follow_status") or 0)
    follower_status = int(u.get("follower_status") or 0)
    is_mutual = (follow_status == 2) or (follow_status == 1 and follower_status == 1)
    return {
        "id": uid,
        "type": "private",
        "name": nickname,
        "douyinId": dyid,
        "secUid": str(u.get("sec_uid") or "").strip(),
        "isMutual": is_mutual,
        "followStatus": follow_status,
        "relation": "互关好友" if is_mutual else "已关注",
    }


def action_sync(auth: DouyinAuth, limit: int = 60) -> int:
    my_uid = str(DouyinAPI.get_my_uid(auth) or "").strip()
    my_sec = str(DouyinAPI.get_my_sec_uid(auth) or "").strip()
    if not my_uid or not my_sec:
        return emit({"ok": False, "error": "无法获取当前账号 UID/sec_uid，请检查抖音登录 Cookie 是否有效"}, 1)

    users_by_id: dict[str, dict] = {}
    try:
        res = DouyinAPI.get_user_following_list(auth, my_uid, my_sec, max_time="0", count=str(min(50, limit)))
        for raw in (res or {}).get("followings") or []:
            item = normalize_user_record(raw)
            if item:
                users_by_id[item["id"]] = item
    except Exception as exc:
        return emit({"ok": False, "error": f"拉取抖音关注列表失败: {exc}"}, 1)

    # 尝试补充粉丝列表中的互关好友
    try:
        res_f = DouyinAPI.get_user_follower_list(auth, my_uid, my_sec, count="30")
        for raw in (res_f or {}).get("followers") or []:
            item = normalize_user_record(raw)
            if item and item["id"] not in users_by_id and item["isMutual"]:
                users_by_id[item["id"]] = item
    except Exception:
        pass

    friends = sorted(users_by_id.values(), key=lambda x: (0 if x["isMutual"] else 1, x["name"]))

    # 将真实昵称回填进 conv_cache.json
    cache = load_cache()
    users_cache = cache.setdefault("users", {})
    for f in friends:
        cur = users_cache.get(f["id"], {})
        cur["user_id"] = int(f["id"])
        cur["raw_uid"] = f["id"]
        cur["nickname"] = f["name"]
        if f.get("douyinId"):
            cur["douyin_id"] = f["douyinId"]
        cur["updated_at"] = int(time.time())
        users_cache[f["id"]] = cur
    save_cache(cache)

    return emit({
        "ok": True,
        "selfUid": my_uid,
        "count": len(friends),
        "mutualCount": sum(1 for x in friends if x["isMutual"]),
        "friends": friends,
    })


def expand_short_url(url: str) -> str:
    try:
        r = dy_requests.get(url, allow_redirects=True, timeout=10, verify=False)
        return str(getattr(r, "url", "") or url)
    except Exception:
        return url


def action_resolve(auth: DouyinAuth, query: str) -> int:
    q = str(query or "").strip()
    if not q:
        return emit({"ok": False, "error": "请输入好友的抖音号、主页链接或昵称"}, 1)

    # 1. 如果直接是纯数字 UID，也尝试在关注列表中查昵称
    if re.fullmatch(r"\d{5,24}", q):
        return emit({
            "ok": True,
            "user": {
                "id": q,
                "type": "private",
                "name": f"抖音好友_{q[-6:]}",
                "douyinId": "",
                "isMutual": False,
                "relation": "好友",
            },
        })

    # 2. 提取 URL（兼容分享口令里的 https://v.douyin.com/xxx 或 https://www.douyin.com/user/xxx）
    url_match = re.search(r"https?://[^\s]+", q)
    if url_match:
        target_url = url_match.group(0).rstrip("，。！？,.)]")
        if "v.douyin.com" in target_url:
            target_url = expand_short_url(target_url)
        if "/user/" in target_url:
            try:
                info = DouyinAPI.get_user_info(auth, target_url)
                u = (info or {}).get("user") or info or {}
                rec = normalize_user_record(u)
                if rec:
                    return emit({"ok": True, "user": rec})
            except Exception as exc:
                return emit({"ok": False, "error": f"解析抖音主页链接失败: {exc}"}, 1)

    # 3. 先在自己的关注列表里按抖音号 / 昵称精确或模糊匹配（最快且最准，零风控）
    clean_q = q.lstrip("@").strip().lower()
    try:
        my_uid = str(DouyinAPI.get_my_uid(auth) or "").strip()
        my_sec = str(DouyinAPI.get_my_sec_uid(auth) or "").strip()
        if my_uid and my_sec:
            res = DouyinAPI.get_user_following_list(auth, my_uid, my_sec, max_time="0", count="50")
            followings = (res or {}).get("followings") or []
            for raw in followings:
                rec = normalize_user_record(raw)
                if not rec:
                    continue
                if rec["douyinId"].lower() == clean_q or rec["name"].lower() == clean_q:
                    return emit({"ok": True, "user": rec})
            for raw in followings:
                rec = normalize_user_record(raw)
                if not rec:
                    continue
                if clean_q in rec["name"].lower() or (rec["douyinId"] and clean_q in rec["douyinId"].lower()):
                    return emit({"ok": True, "user": rec})
    except Exception:
        pass

    # 4. 全网搜索用户（抖音号或昵称）
    try:
        sr = DouyinAPI.search_user(auth, q.lstrip("@").strip(), offset="0", num="10")
        user_list = (sr or {}).get("user_list") or []
        candidates = []
        for entry in user_list:
            u = entry.get("user_info") if isinstance(entry, dict) and "user_info" in entry else entry
            rec = normalize_user_record(u)
            if rec:
                candidates.append(rec)
        # 优先精确匹配抖音号或昵称
        for c in candidates:
            if c["douyinId"].lower() == clean_q or c["name"].lower() == clean_q:
                return emit({"ok": True, "user": c})
        if candidates:
            return emit({"ok": True, "user": candidates[0]})
    except Exception as exc:
        return emit({"ok": False, "error": f"搜索抖音用户失败: {exc}"}, 1)

    return emit({"ok": False, "error": f"未找到匹配「{q}」的抖音用户，建议先关注对方后点「一键拉取抖音好友」，或直接粘贴 TA 的抖音主页链接"}, 1)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--action", choices=["sync", "resolve"], required=True)
    parser.add_argument("--query", default="")
    parser.add_argument("--limit", type=int, default=60)
    args = parser.parse_args()

    load_dotenv(dotenv_path=str(ENV_FILE), override=True)
    cookies = (os.getenv("DY_COOKIES") or "").strip()
    if not cookies:
        return emit({"ok": False, "error": "dyonebot 尚未登录抖音（请先扫码或导入 Cookie）"}, 1)

    try:
        auth = DouyinAuth.from_cookie(cookies, bootstrap_creator=False)
    except Exception as exc:
        return emit({"ok": False, "error": f"初始化抖音会话失败: {exc}"}, 1)

    if args.action == "sync":
        return action_sync(auth, limit=args.limit)
    return action_resolve(auth, args.query)


if __name__ == "__main__":
    sys.exit(main())
