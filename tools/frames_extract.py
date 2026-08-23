#!/usr/bin/env python3
"""
视频抽帧 → Qwen-VL 读板书（cyx-notes 双轨版「视觉轨」，三路合流版）。

三路合流（2026-08-23 cyx 自提方案，写死进 cyx-notes SKILL.md）：
  1. scene 场景切换 —— ffmpeg scene 滤镜给每帧算 0~1 "画面差异分"，抓翻页/切镜头这种全画面大跳变
  2. 周期兜底 —— 每 [period] 秒强制一帧，抓"老师一笔一笔写板书"这种同场景里的局部增量（scene 分只有 0.02~0.08 抓不到，但周期兜底能兜住）
  3. 帧间相似度去重 —— dHash（差值哈希 16x16=256bit）算汉明距离，与上一保留帧太像的丢弃、真变了的留下

识别：去重后的关键帧按时间分组（每组 ≤4 帧）→ PIL 拼 2x2 → qwen-vl-plus 读板书。

用法: python frames_extract.py <视频.mp4> <输出前缀> [--period 12] [--threshold 0.15] [--dup 12] [--vision qwen|deepseek]
输出: UTF-8（强制，视觉模型可能返回数学符号如 ∃，GBK 编不了会崩）。

视觉后端（--vision）:
  qwen（默认）   — DashScope qwen-vl-plus，key 走 CYX_DASHSCOPE_API_KEY → proxy/secrets.json → shelter/.env
  deepseek      — deepseek-v4-flash-vision-exp（平台视觉实验模型），走 OpenAI 原生端点 /v1/chat/completions + image_url，
                   key 走 ANTHROPIC_AUTH_TOKEN → ANTHROPIC_API_KEY → proxy/secrets.json。
                   注意：deepseek-v4-flash（文本）不支持图像，必须用 vision-exp；anthropic 兼容端点对 flash 无视觉。
"""
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from PIL import Image


def load_key():
    if os.environ.get("CYX_DASHSCOPE_API_KEY"):
        return os.environ["CYX_DASHSCOPE_API_KEY"]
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
    env = r"D:\Claude code\shelter\.env"
    try:
        with open(env, encoding="utf-8") as f:
            for line in f:
                if line.startswith("DASHSCOPE_API_KEY="):
                    return line.strip().split("=", 1)[1]
    except Exception:
        pass
    return ""


def run(cmd, timeout=60):
    r = subprocess.run(cmd, capture_output=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError("cmd failed: %s\n%s" % (" ".join(cmd), r.stderr.decode("utf-8", "ignore")[-500:]))
    return r


def probe_duration(video):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
               "-of", "csv=p=0", video]).stdout
    return float(out.decode().strip())


# ---------- 第 1 路：scene 场景切换 ----------
def detect_scene(video, threshold):
    """ffmpeg scene 滤镜检测场景切换帧，返回时间点列表（秒）。"""
    cmd = ["ffmpeg", "-y", "-i", video,
           "-vf", "select='gt(scene,%g)',showinfo" % threshold,
           "-f", "null", "-"]
    r = subprocess.run(cmd, capture_output=True, timeout=300)
    # showinfo 输出在 stderr，每选中帧打一行 pts_time:X.XXXXXX
    times = []
    for m in re.finditer(r"pts_time:([0-9.]+)", r.stderr.decode("utf-8", "ignore")):
        try:
            times.append(float(m.group(1)))
        except ValueError:
            pass
    return times


# ---------- 去重工具：dHash + 汉明距离 ----------
def dhash(img, hash_size=16):
    img = img.convert("L").resize((hash_size + 1, hash_size))
    bits = []
    for row in range(hash_size):
        for col in range(hash_size):
            bits.append(img.getpixel((col, row)) > img.getpixel((col + 1, row)))
    return bits


def hamming(a, b):
    return sum(1 for x, y in zip(a, b) if x != y)


def extract_frame(video, t, out_path, timeout=30):
    """抽单帧，统一 scale 480x270（板书拉伸可接受，xstack 需同尺寸）。"""
    run(["ffmpeg", "-y", "-ss", str(t), "-i", video, "-frames:v", "1",
         "-vf", "scale=480:270", "-q:v", "3", out_path], timeout=timeout)


def montage(files, cols=2):
    """PIL 拼 2x2 网格图，返回 base64 data_url。"""
    imgs = [Image.open(f).convert("RGB") for f in files]
    w, h = imgs[0].size
    rows = (len(imgs) + cols - 1) // cols
    canvas = Image.new("RGB", (w * cols, h * rows), (255, 255, 255))
    for i, im in enumerate(imgs):
        canvas.paste(im, ((i % cols) * w, (i // cols) * h))
    out = tempfile.NamedTemporaryFile(suffix=".jpg", delete=False)
    out.close()
    canvas.save(out.name, quality=85)
    with open(out.name, "rb") as f:
        b64 = "data:image/jpeg;base64," + base64.b64encode(f.read()).decode()
    os.unlink(out.name)
    return b64


def load_ds_key():
    """DeepSeek 平台 key（视觉后端用）。来源：ANTHROPIC_AUTH_TOKEN → ANTHROPIC_API_KEY → proxy/secrets.json。"""
    for k in ("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"):
        v = os.environ.get(k)
        if v:
            return v
    sec = r"D:\Claude code\cyx-chat\proxy\secrets.json"
    try:
        if os.path.exists(sec):
            with open(sec, encoding="utf-8") as f:
                d = json.load(f)
            for k in ("anthropicApiKey", "deepseekApiKey", "apiKey"):
                if d.get(k):
                    return d[k]
    except Exception:
        pass
    return ""


def vision(data_url, prompt, key, timeout=90, backend="qwen"):
    """读屏 OCR。backend: qwen（DashScope qwen-vl-plus，默认）| deepseek（deepseek-v4-flash-vision-exp）。"""
    if backend == "deepseek":
        return vision_deepseek(data_url, prompt, key, timeout)
    body = json.dumps({
        "model": "qwen-vl-plus",
        "messages": [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": data_url}},
            {"type": "text", "text": prompt},
        ]}],
        "max_tokens": 1500,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
        data=body,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return data["choices"][0]["message"]["content"]
    except urllib.error.HTTPError as e:
        return "ERR: HTTP %s %s" % (e.code, e.read().decode("utf-8", "ignore")[:300])
    except Exception as e:
        return "ERR: %s" % e


def vision_deepseek(data_url, prompt, key, timeout=90, retries=3):
    """DeepSeek 视觉后端：deepseek-v4-flash-vision-exp，走 anthropic 兼容端点（cyx 对话同款）。
    2026-08-23 重大改进（lzt 假设验证成立）：OpenAI 原生端点是 reasoning 模型，复杂拼图把答案
    全塞进 reasoning_content（英文散文）；anthropic 端点把思考隔离在 thinking 块、最终答案干净
    留在 text 块。所以改走 /anthropic/v1/messages，优先取 text 块。
    注意 data_url 要剥掉 data:image/...;base64, 前缀，anthropic 端点只收裸 base64。
    max_tokens 3000 实测不够（复杂拼图 thinking 吃光额度 → text 空），加 8000；仍偶发 text 空
    （复杂拼图 thinking 超 8000），text 空时 fallback 到 thinking 块保内容不丢。
    retries：网络波动（装修断电/流量）会 10054/10061，自动重试 3 次、间隔递增自愈。"""
    raw = data_url.split(",", 1)[1] if "," in data_url else data_url
    body = json.dumps({
        "model": "deepseek-v4-flash-vision-exp",
        "max_tokens": 8000,
        "messages": [{"role": "user", "content": [
            {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": raw}},
            {"type": "text", "text": prompt},
        ]}],
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://api.deepseek.com/anthropic/v1/messages",
        data=body,
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
    )
    last_err = ""
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            # anthropic 端点：content 是 blocks 数组；text 块 = 干净答案，thinking 块 = 思考
            parts = [blk.get("text") or "" for blk in data.get("content", []) if blk.get("type") == "text"]
            text = "\n".join(p for p in parts if p)
            if not text.strip():
                # text 空（thinking 太长吃光 max_tokens，text 未生成）：fallback 到 thinking 块，
                # 保证内容不丢（宁可英文散文，不留白）。合成笔记时 cyx 会重新整理。
                think = [blk.get("thinking") or "" for blk in data.get("content", []) if blk.get("type") == "thinking"]
                text = "\n".join(t for t in think if t)
            return text
        except urllib.error.HTTPError as e:
            last_err = "HTTP %s %s" % (e.code, e.read().decode("utf-8", "ignore")[:300])
            if attempt < retries - 1 and e.code >= 500:
                time.sleep(3 * (attempt + 1))
                continue
            return "ERR: %s" % last_err
        except Exception as e:
            last_err = str(e)
            if attempt < retries - 1:
                time.sleep(3 * (attempt + 1))
                continue
            return "ERR: %s" % last_err
    return "ERR: %s" % last_err


PROMPT = """这是高数教学视频《夹逼定理求数列极限》屏幕截图拼图（每格按时间顺序左→右、上→下，均为关键帧）。
请把【板书/屏幕上出现的数学内容】完整摘录：公式、定义、题目、步骤、关键结论。
只报告屏幕上的客观内容，不要推测讲课内容；每格都要写（内容很少也要写"该格板书极少"）。
按格子顺序输出，格式：格N(时间点x:xx): 内容
公式用 LaTeX 保留。中文回答。"""


def parse_failed_groups(path):
    """解析旧输出文件，返回需要重跑的组号集合——块内容为空或以 ERR: 开头即为失败。

    块格式（脚本每组的打印）：
        == 组0 (0-144s) ==\n内容...\n== 组1 (144-156s) ==\n内容...
    """
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            text = f.read()
    except Exception:
        return None  # 文件读不了，视为不续跑
    failed = set()
    for m in re.finditer(r"== 组(\d+)\s*\(([^)]*)\)\s*==\n(.*?)(?=\n== 组|\Z)", text, re.DOTALL):
        gi = int(m.group(1))
        content = m.group(3).strip()
        if not content or content.startswith("ERR:"):
            failed.add(gi)
    return failed


def main():
    args = sys.argv[1:]
    if len(args) < 2:
        print("ERR: 用法 python frames_extract.py <视频.mp4> <输出前缀> [--period 12] [--threshold 0.15] [--dup 12] [--vision qwen|deepseek] [--resume-from <旧输出文件>]")
        return 1
    video, prefix = args[0], args[1]
    period = 12
    threshold = 0.15
    dup_thresh = 12
    backend = "qwen"
    resume_from = None
    for i in range(2, len(args)):
        if args[i] == "--period" and i + 1 < len(args):
            period = int(args[i + 1])
        elif args[i] == "--threshold" and i + 1 < len(args):
            threshold = float(args[i + 1])
        elif args[i] == "--dup" and i + 1 < len(args):
            dup_thresh = int(args[i + 1])
        elif args[i] == "--vision" and i + 1 < len(args):
            backend = args[i + 1]
        elif args[i] == "--resume-from" and i + 1 < len(args):
            resume_from = args[i + 1]
    if not os.path.exists(video):
        print("ERR: 视频不存在 %s" % video)
        return 1
    key = load_key()
    if backend == "deepseek":
        key = load_ds_key()
        if not key:
            print("ERR: 找不到 DeepSeek API key")
            return 1
    elif not key:
        print("ERR: 找不到 DashScope API key")
        return 1

    # qwen-vl 可能返回数学符号（∃⊂∏ 等）GBK 编不了，强制 UTF-8 输出
    try:
        sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    except Exception:
        pass

    dur = probe_duration(video)
    # 第 1 路：scene 场景切换
    scene_times = detect_scene(video, threshold)
    # 第 2 路：周期兜底
    periodic_times = [float(t) for t in range(0, int(dur) + 1, period)]
    # 合并排序去重时间点
    times = sorted(set(round(t, 3) for t in scene_times + periodic_times))
    print("INFO: scene=%d 帧, periodic=%d 帧, 合并候选=%d, 视频时长=%.0fs" % (
        len(scene_times), len(periodic_times), len(times), dur), flush=True)

    # 第 3 路：逐帧抽帧 + dHash 去重
    keep = []  # (time, path)
    last_hash = None
    with tempfile.TemporaryDirectory() as tmp:
        for i, t in enumerate(times):
            p = os.path.join(tmp, "k_%05d.jpg" % i)
            try:
                extract_frame(video, t, p)
            except Exception:
                continue
            h = dhash(Image.open(p))
            if last_hash is None or hamming(h, last_hash) >= dup_thresh:
                keep.append((t, p))
                last_hash = h
        print("INFO: 去重后保留 %d 帧（周期 %.0fs 内若画面静止则只留 1 帧）" % (len(keep), period), flush=True)

        # 分组：每组 ≤4 帧拼 2x2
        all_groups = [keep[i:i + 4] for i in range(0, len(keep), 4)]

        # 断点续跑：--resume-from 旧输出文件 → 只跑里面失败/为空的组，好的组跳过不重烧 token
        resume_failed = parse_failed_groups(resume_from) if resume_from else None
        if resume_failed is not None:
            todo = [(gi, g) for gi, g in enumerate(all_groups) if gi in resume_failed]
            print("INFO: 断点续跑，只跑失败/空组 %d 个（共 %d 组）" % (len(todo), len(all_groups)), flush=True)
        else:
            todo = list(enumerate(all_groups))

        for gi, group in todo:
            files = [p for _, p in group]
            t0 = group[0][0]
            t1 = group[-1][0]
            b64 = montage(files, cols=2)
            labels = ", ".join("格%d=%d:%02d" % (j + 1, int(t) // 60, int(t) % 60) for j, (t, _) in enumerate(group))
            text = vision(b64, PROMPT + "\n（拼图格子时间对应：%s）" % labels, key, backend=backend)
            print("== 组%d (%.0f-%.0fs) ==\n%s" % (gi, t0, t1, text), flush=True)
    print("INFO: 全部完成，共 %d 组拼图" % len(all_groups), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
