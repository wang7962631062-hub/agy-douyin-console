#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dyonebot 面板内扫码登录脚本 (dy-bot/login_qr.py)

由 AGY抖音猫猫控制台 (src/dyonebot-manager.js) 在后台静默拉起：
- 工作目录 (cwd): dyonebot/douyin-spider
- 二维码输出路径: dy-bot/login_qr.png（原子写入，供控制台页面实时渲染）
- 日志输出路径:   dy-bot/login_log.txt（供控制台展示扫码进度与风控错误详情）
- 登录成功落盘:   douyin-spider/.env 的 DY_COOKIES（及可选安全票据字段）
"""

import os
import re
import sys
import time
import traceback
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
ROOT_DIR = SCRIPT_DIR.parent
SPIDER_DIR = ROOT_DIR / "douyin-spider"
ENV_FILE = SPIDER_DIR / ".env"
QR_PNG = SCRIPT_DIR / "login_qr.png"
LOGIN_LOG = SCRIPT_DIR / "login_log.txt"

if str(SPIDER_DIR) not in sys.path:
    sys.path.insert(0, str(SPIDER_DIR))


def log_line(msg: str) -> None:
    ts = time.strftime("%H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line, flush=True)
    try:
        LOGIN_LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOGIN_LOG.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def reset_log() -> None:
    try:
        LOGIN_LOG.parent.mkdir(parents=True, exist_ok=True)
        LOGIN_LOG.write_text("", encoding="utf-8")
    except Exception:
        pass


def write_qr_png(qr_url: str) -> None:
    import qrcode

    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=8,
        border=2,
    )
    qr.add_data(qr_url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    tmp_path = QR_PNG.with_suffix(".tmp.png")
    img.save(str(tmp_path), format="PNG")
    os.replace(str(tmp_path), str(QR_PNG))
    log_line("二维码已生成，请使用抖音 App 扫码并在手机上确认登录。")


def upsert_env_vars(env_file: Path, updates: dict[str, str]) -> None:
    env_file.parent.mkdir(parents=True, exist_ok=True)
    existing_lines = (
        env_file.read_text(encoding="utf-8").splitlines()
        if env_file.exists()
        else []
    )

    remaining = dict(updates)
    out_lines: list[str] = []
    for line in existing_lines:
        matched_key = None
        for key in list(remaining.keys()):
            if re.match(rf"^\s*{re.escape(key)}\s*=", line):
                matched_key = key
                break
        if matched_key is not None:
            val = str(remaining.pop(matched_key)).replace("\\", "\\\\").replace('"', '\\"')
            out_lines.append(f'{matched_key}="{val}"')
        else:
            out_lines.append(line)

    for key, raw_val in remaining.items():
        val = str(raw_val).replace("\\", "\\\\").replace('"', '\\"')
        if out_lines and out_lines[-1] != "":
            out_lines.append("")
        out_lines.append(f'{key}="{val}"')

    tmp_file = env_file.with_name(f"{env_file.name}.tmp.{os.getpid()}.{int(time.time() * 1000)}")
    tmp_file.write_text("\n".join(out_lines).rstrip("\n") + "\n", encoding="utf-8")
    os.replace(str(tmp_file), str(env_file))


def main() -> int:
    reset_log()
    timeout_sec = int(os.environ.get("DYBOT_QR_TIMEOUT", "300") or "300")
    log_line(f"启动抖音扫码登录流程（超时 {timeout_sec} 秒）...")

    try:
        from loguru import logger as loguru_logger

        loguru_logger.remove()
        loguru_logger.add(
            lambda m: log_line(str(m).strip()),
            format="{message}",
            level="INFO",
        )
    except Exception:
        pass

    try:
        # 先加载 dy_apis.douyin_api 以规避 DouYin_Spider 内部 builder.auth 循环导入
        import dy_apis.douyin_api  # noqa: F401
        from dy_apis.login_api import DYLoginApi

        api = DYLoginApi()

        def on_qrcode(qr_url: str) -> None:
            if not qr_url:
                return
            try:
                write_qr_png(qr_url)
            except Exception as exc:
                log_line(f"LOGIN_FAILED: 写入二维码图片失败: {exc}")

        auth = api.qrcode_login(
            timeout=timeout_sec,
            show_qr=False,
            on_qrcode=on_qrcode,
        )

        cookie_str = (getattr(auth, "cookie_str", "") or "").strip()
        cookie_map = getattr(auth, "cookie", None) or {}
        has_session = any(
            cookie_map.get(k) for k in ("sessionid", "sessionid_ss", "sid_tt")
        ) or bool(re.search(r"(?:^|;\s*)(?:sessionid|sessionid_ss|sid_tt)=[^;\s]+", cookie_str))

        if not cookie_str or not has_session:
            log_line("LOGIN_FAILED: 扫码流程结束但未获取到有效 sessionid Cookie")
            return 1

        updates: dict[str, str] = {"DY_COOKIES": cookie_str}
        for attr, env_key in (
            ("ticket", "DY_TICKET"),
            ("ts_sign", "DY_TS_SIGN"),
            ("client_cert", "DY_CLIENT_CERT"),
            ("private_key", "DY_PRIVATE_KEY"),
        ):
            v = getattr(auth, attr, None)
            if v:
                updates[env_key] = str(v)

        upsert_env_vars(ENV_FILE, updates)
        log_line(f"扫码登录成功！已保存 {len(cookie_map)} 项 Cookie 凭据至 .env。")
        return 0

    except KeyboardInterrupt:
        log_line("扫码登录已取消。")
        return 130
    except Exception as exc:
        err_text = str(exc).strip() or repr(exc)
        log_line(f"LOGIN_FAILED: {err_text}")
        tb_last = traceback.format_exc().strip().splitlines()[-1]
        if tb_last and tb_last not in err_text:
            log_line(tb_last)
        return 1


if __name__ == "__main__":
    sys.exit(main())
