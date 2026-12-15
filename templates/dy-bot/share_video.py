#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dyonebot 主动分享抖音视频给好友/群聊执行脚本 (dy-bot/share_video.py)

由 AGY抖音猫猫控制台 (src/dyonebot-manager.js) 在后台静默调用：
- 优先使用 DouyinAPI.send_share_aweme 发送原生抖音视频卡片；
- 若附带自然安利附言 (--note)，卡片发出后补发一条短句文本；
- 若原生卡片接口因风控/群聊限制失败，自动降级为文本消息（附言 + 视频链接），确保送达；
- 兼容私聊 (conversation_type=1) 与群聊 (conversation_type=2)。
"""

import argparse
import json
import os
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

# 先加载 dy_apis.douyin_api 以规避 DouYin_Spider 内部 builder.auth 循环导入
import dy_apis.douyin_api  # noqa: F401
from builder.auth import DouyinAuth
from builder.header import HeaderBuilder, HeaderType
from builder.proto import ProtoBuilder
from dy_apis.douyin_api import DouyinAPI, protobuf_to_dict
from static import Response_pb2 as ResponseProto
from utils import http_client as requests
from utils.dy_util import generate_a_bogus, splice_url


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


def send_im_raw(
    auth: DouyinAuth,
    conversation_id: str,
    conversation_short_id: int,
    ticket: str,
    message_type: int,
    content: dict,
    conversation_type: int = 1,
) -> tuple[bool, str]:
    """兼容私聊 (conversation_type=1) 与群聊 (conversation_type=2) 的底层 IM 发送。"""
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

    resp = requests.post(
        url,
        params=params,
        headers=headers.get(),
        verify=False,
        cookies=auth.cookie,
        data=request_proto.SerializeToString(),
    )
    response_proto = ResponseProto.Response()
    response_proto.ParseFromString(resp.content)
    resp_json = protobuf_to_dict(response_proto)
    ok = resp_json.get("message") == "OK"
    return ok, "" if ok else str(resp_json)


def send_text(
    auth: DouyinAuth,
    conversation_id: str,
    conversation_short_id: int,
    ticket: str,
    text: str,
    conversation_type: int = 1,
) -> tuple[bool, str]:
    payload = {
        "aweType": 700,
        "type": 0,
        "richTextInfos": [],
        "text": str(text),
    }
    return send_im_raw(
        auth,
        conversation_id,
        conversation_short_id,
        ticket,
        DouyinAPI.IM_TEXT,
        payload,
        conversation_type=conversation_type,
    )


def send_aweme_card(
    auth: DouyinAuth,
    conversation_id: str,
    conversation_short_id: int,
    ticket: str,
    video_url: str,
    conversation_type: int = 1,
) -> tuple[bool, str]:
    from dy_apis.douyin_im_media import DouyinIMMedia

    detail = DouyinAPI._share_detail(auth, video_url)
    payload = DouyinIMMedia.build_share_aweme_content(
        detail,
        uid=DouyinAPI._share_uid(auth),
    )
    return send_im_raw(
        auth,
        conversation_id,
        conversation_short_id,
        ticket,
        DouyinAPI.IM_SHARE_AWEME,
        payload,
        conversation_type=conversation_type,
    )


def emit(payload: dict, code: int = 0) -> int:
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    return code


def main() -> int:
    parser = argparse.ArgumentParser(description="Share a Douyin video to a friend or group")
    parser.add_argument("--target-id", required=True)
    parser.add_argument("--target-type", choices=["private", "group"], default="private")
    parser.add_argument("--video-url", required=True)
    parser.add_argument("--video-title", default="")
    parser.add_argument("--note", default="")
    args = parser.parse_args()

    load_dotenv(dotenv_path=str(ENV_FILE), override=True)
    cookies = (os.getenv("DY_COOKIES") or "").strip()
    if not cookies:
        return emit({"ok": False, "error": "dyonebot 尚未登录抖音（.env 缺少 DY_COOKIES）"}, 1)

    try:
        auth = DouyinAuth.from_cookie(cookies, bootstrap_creator=False)
    except Exception as exc:
        return emit({"ok": False, "error": f"初始化抖音会话失败: {exc}"}, 1)

    cache = load_cache()
    target_id = str(args.target_id).strip()
    target_type = args.target_type
    conv_type = 2 if target_type == "group" else 1

    conv_id = ""
    conv_short_id = 0
    ticket = ""

    if target_type == "private":
        u = (cache.get("users") or {}).get(target_id) or {}
        conv_id = str(u.get("conversation_id") or "")
        conv_short_id = int(u.get("conversation_short_id") or 0)
        ticket = str(u.get("ticket") or "")
        if not (conv_id and conv_short_id and ticket):
            try:
                raw_uid = int(u.get("raw_uid") or target_id)
                conv_id, conv_short_id, ticket = DouyinAPI.create_conversation(auth, raw_uid)
                cache.setdefault("users", {})[target_id] = {
                    **u,
                    "user_id": int(target_id),
                    "raw_uid": str(raw_uid),
                    "conversation_id": conv_id,
                    "conversation_short_id": int(conv_short_id),
                    "ticket": ticket,
                    "updated_at": int(time.time()),
                }
                save_cache(cache)
            except Exception as exc:
                return emit({"ok": False, "error": f"创建/获取好友私信会话失败: {exc}"}, 1)
    else:
        g = (cache.get("groups") or {}).get(target_id) or {}
        conv_id = str(g.get("conversation_id") or "")
        conv_short_id = int(g.get("conversation_short_id") or 0)
        ticket = str(g.get("ticket") or "")
        if not (conv_id and conv_short_id):
            return emit({"ok": False, "error": f"未找到群聊 {target_id} 的抖音会话信息（请先让群内产生一条消息）"}, 1)

    note = str(args.note or "").strip()
    video_url = str(args.video_url or "").strip()
    video_title = str(args.video_title or "").strip()

    # 1. 优先发送原生抖音视频卡片
    card_ok = False
    card_err = ""
    try:
        card_ok, card_err = send_aweme_card(
            auth, conv_id, conv_short_id, ticket, video_url, conversation_type=conv_type
        )
    except Exception as exc:
        card_err = str(exc)

    if card_ok:
        note_sent = False
        if note:
            try:
                time.sleep(0.4)
                note_sent, _ = send_text(auth, conv_id, conv_short_id, ticket, note, conversation_type=conv_type)
            except Exception:
                note_sent = False
        return emit({
            "ok": True,
            "mode": "card",
            "noteSent": note_sent,
            "targetId": target_id,
            "targetType": target_type,
            "videoUrl": video_url,
        })

    # 2. 原生卡片失败则降级发送「附言 + 链接」文本消息
    fallback_parts = []
    if note:
        fallback_parts.append(note)
    elif video_title:
        fallback_parts.append(f"刷到个有意思的：{video_title[:50]}")
    fallback_parts.append(video_url)
    fallback_text = "\n".join(fallback_parts)

    try:
        txt_ok, txt_err = send_text(auth, conv_id, conv_short_id, ticket, fallback_text, conversation_type=conv_type)
        if txt_ok:
            return emit({
                "ok": True,
                "mode": "text_fallback",
                "cardError": card_err[:160],
                "targetId": target_id,
                "targetType": target_type,
                "videoUrl": video_url,
            })
        return emit({"ok": False, "error": f"视频卡片与文本兜底发送均失败: card={card_err[:120]} | text={txt_err[:120]}"}, 1)
    except Exception as exc:
        return emit({"ok": False, "error": f"发送分享消息异常: {exc} (card_err={card_err[:120]})"}, 1)


if __name__ == "__main__":
    sys.exit(main())
