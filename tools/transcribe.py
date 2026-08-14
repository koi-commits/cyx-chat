#!/usr/bin/env python3
"""
转写音频为文字（DashScope qwen3-asr-flash）。
用法: python transcribe.py <音频文件.mp3|.wav>
输出: 转写文字到 stdout。出错输出 ERR: 开头并返回非 0。

API key 来源: env CYX_DASHSCOPE_API_KEY → cyx-chat/proxy/secrets.json → shelter/.env。
端点: POST https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation
模型: qwen3-asr-flash（实测有效；账号模型列表里的 qwen-audio-3.0-asr-flash 调用会报 format is empty）
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.request


def load_key():
    # 1) 环境变量优先（统一 secrets 约定）
    if os.environ.get("CYX_DASHSCOPE_API_KEY"):
        return os.environ["CYX_DASHSCOPE_API_KEY"]
    # 2) cyx-chat proxy secrets.json（filter.js 同款来源）
    sec = r"D:\Claude code\cyx-chat\proxy\secrets.json"
    try:
        if os.path.exists(sec):
            with open(sec, encoding="utf-8") as f:
                d = json.load(f)
            k = d.get("dashscopeApiKey") or ""
            if k:
                return k
    except Exception:
        pass
    # 3) shelter/.env 兜底
    env = r"D:\Claude code\shelter\.env"
    try:
        with open(env, encoding="utf-8") as f:
            for line in f:
                if line.startswith("DASHSCOPE_API_KEY="):
                    return line.strip().split("=", 1)[1]
    except Exception:
        pass
    return ""


def main():
    if len(sys.argv) < 2:
        print("ERR: 用法 python transcribe.py <音频文件>")
        return 1
    audio = sys.argv[1]
    if not os.path.exists(audio):
        print(f"ERR: 文件不存在 {audio}")
        return 1

    key = load_key()
    if not key:
        print("ERR: 找不到 DashScope API key（env CYX_DASHSCOPE_API_KEY / proxy/secrets.json / shelter/.env）")
        return 1

    ext = os.path.splitext(audio)[1].lower().lstrip(".") or "mpeg"
    mime = {"mp3": "audio/mpeg", "wav": "audio/wav"}.get(ext, "audio/" + ext)

    with open(audio, "rb") as f:
        b64 = "data:%s;base64," % mime + base64.b64encode(f.read()).decode()

    body = {
        "model": "qwen3-asr-flash",
        "input": {"messages": [{"role": "user", "content": [{"audio": b64}]}]},
    }
    url = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        text = data["output"]["choices"][0]["message"]["content"][0]["text"]
        print(text)
        return 0
    except urllib.error.HTTPError as e:
        print("ERR: HTTP %s %s" % (e.code, e.read().decode("utf-8", "ignore")[:300]))
        return 1
    except Exception as e:
        print("ERR: %s" % e)
        return 1


if __name__ == "__main__":
    sys.exit(main())
