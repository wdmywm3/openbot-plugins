"""在 OpenBot 受管进程里识别当前聊天的手牌截图。"""

import base64
import io
import json
import os
import sys
from functools import lru_cache
from pathlib import Path

HONORS = {"ew": "东", "sw": "南", "ww": "西", "nw": "北", "rd": "中", "gd": "发", "wd": "白"}
SUITS = {"n": "万", "p": "筒", "b": "索"}


class ReaderError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def read_config(root, name):
    try:
        return json.loads((root / name).read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ReaderError("MODEL_FILE_MISSING", f"缺少模型文件 {name}，请重新准备插件依赖") from exc
    except (ValueError, OSError) as exc:
        raise ReaderError("MODEL_CONFIG_INVALID", f"无法读取模型配置 {name}") from exc


@lru_cache(maxsize=1)
def load_model():
    import numpy as np
    import onnxruntime as ort

    directory = os.environ.get("OPENBOT_MODEL_DIR")
    if not directory:
        raise ReaderError("MODEL_NOT_READY", "模型尚未准备好，请先准备插件依赖")
    root = Path(directory)
    config = read_config(root, "config.json")
    processor = read_config(root, "preprocessor_config.json")
    try:
        labels = tuple(config["id2label"][str(i)] for i in range(34))
        expected = set(HONORS) | {str(i) + suit for suit in SUITS for i in range(1, 10)}
        size = (processor["size"]["width"], processor["size"]["height"])
        mean = np.asarray(processor["image_mean"], dtype=np.float32)
        std = np.asarray(processor["image_std"], dtype=np.float32)
        scale = np.float32(processor["rescale_factor"])
        if (set(labels) != expected or size != (224, 224) or processor["resample"] != 2
                or mean.shape != (3,) or std.shape != (3,) or not np.all(std > 0) or not scale > 0):
            raise ValueError
    except (KeyError, ValueError, TypeError) as exc:
        raise ReaderError("MODEL_CONFIG_INVALID", "模型配置与麻将牌面识别不匹配") from exc
    weights = root / "model.onnx"
    if not weights.is_file():
        raise ReaderError("MODEL_FILE_MISSING", "缺少模型文件 model.onnx，请重新准备插件依赖")
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    try:
        session = ort.InferenceSession(str(weights), options, providers=["CPUExecutionProvider"])
    except Exception as exc:
        raise ReaderError("MODEL_LOAD_FAILED", "无法加载麻将识别模型，请重新准备插件依赖") from exc
    return session, labels, size, mean, std, scale


def decode_image(payload):
    from PIL import Image

    images = payload.get("images")
    if payload.get("reason") == "not_retained":
        raise ReaderError("IMAGE_NOT_RETAINED", "原图未保留，请重新发送截图")
    if not images:
        raise ReaderError("IMAGE_MISSING", "未收到图片，请重新发送截图")
    try:
        raw = base64.b64decode(images[0]["data"], validate=True)
        with Image.open(io.BytesIO(raw), formats=("PNG", "JPEG", "WEBP")) as source:
            if max(source.size) > 8192 or source.width * source.height > 16_000_000:
                raise ReaderError("IMAGE_TOO_LARGE", f"图片为 {source.width}×{source.height}，"
                                  "单边最多 8192 像素，总计最多 1600 万像素，请裁剪到手牌区域")
            return source.convert("RGB")
    except (OSError, ValueError, KeyError, TypeError, Image.DecompressionBombError) as exc:
        raise ReaderError("IMAGE_INVALID", "图片解码失败，请重新发送截图") from exc


def locate_row(image):
    import cv2
    import numpy as np

    gray = np.asarray(image.convert("L"))
    mask = cv2.threshold(gray, 150, 255, cv2.THRESH_BINARY)[1]
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), dtype=np.uint8))
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    rows = [r for r in map(cv2.boundingRect, contours) if r[3] >= 40 and r[2] > 3 * r[3]]
    if not rows:
        raise ReaderError("ROW_NOT_FOUND", "未找到手牌行，请截取同一排完整手牌")
    x, y, w, h = max(rows, key=lambda r: r[2] * r[3])
    # 用重复出现的竖直牌缝估计牌数，边界不明显时按常见牌宽估算。
    strip = gray[y:y + h, x:x + w].astype(np.int16)
    edge = np.mean(np.abs(np.diff(strip, axis=1)), axis=0)
    count = round(w / (0.56 * h))
    best = 12
    for n in range(4, 19):
        if not 0.46 <= w / n / h <= 0.8:
            continue
        gap = max(2, round(w / n * 0.05))
        scores = [edge[i - gap:i + gap].max() for i in (round(w * j / n) for j in range(1, n))]
        score = np.percentile(scores, 25)
        if score > best:
            count, best = n, score
    if count > 18:
        raise ReaderError("ROW_TOO_WIDE", "手牌区域过宽，请只保留一排手牌")
    return (x, y, w, h), count


def recognize(image, mapping):
    import numpy as np
    from PIL import Image

    row, count = locate_row(image)
    x, y, w, h = row
    session, labels, size, mean, std, scale = load_model()
    suits = dict(SUITS)
    if isinstance(mapping, dict):
        for key, value in mapping.items():
            if key in SUITS and isinstance(value, str) and 0 < len(value.strip()) <= 8:
                suits[key] = value.strip()
    batch = []
    for i in range(count):
        crop = image.crop((x + round(i * w / count), y, x + round((i + 1) * w / count), y + h))
        pixels = np.asarray(crop.resize(size, Image.Resampling.BILINEAR), dtype=np.float32)
        batch.append(((pixels * scale - mean) / std).transpose(2, 0, 1))
    scores = np.concatenate([
        session.run(["logits"], {"pixel_values": np.stack(batch[i:i + 4])})[0]
        for i in range(0, count, 4)
    ])
    if scores.shape != (count, len(labels)) or not np.isfinite(scores).all():
        raise ReaderError("MODEL_OUTPUT_INVALID", "模型未返回有效牌面结果")
    exp = np.exp(scores - scores.max(axis=1, keepdims=True))
    tiles = []
    for index, probs in enumerate(exp / exp.sum(axis=1, keepdims=True)):
        top, second = probs.argsort()[-2:][::-1]
        label = labels[top]
        name = HONORS[label] if label in HONORS else label[0] + suits[label[-1]]
        tiles.append({"index": index, "label": label, "cn": name,
                      "confidence": round(float(probs[top]), 3), "second": labels[second]})
    return {"ok": True, "hand_row": row, "count": count, "tiles": tiles,
            "text": " ".join(tile["cn"] for tile in tiles)}


def send(**message):
    print(json.dumps(message, ensure_ascii=False), flush=True)


def handle(run):
    rid = run["runId"]
    if run.get("exportName") != "recognizeMahjong":
        raise ReaderError("UNKNOWN_EXPORT", "未找到对应的麻将识别工具")
    if "readMessageAttachment" not in run.get("apiMethods", []):
        raise ReaderError("HISTORY_REQUIRED", "当前调用无权读取聊天图片")
    ctx = run["context"]
    args = ctx.get("input") or {}
    mid, index = args.get("messageId"), args.get("index", 0)
    if not isinstance(mid, str) or not mid.strip() or len(mid) > 200:
        raise ReaderError("MESSAGE_REQUIRED", "请指定当前聊天中的图片消息")
    if type(index) is not int or not 0 <= index <= 7:
        raise ReaderError("INDEX_INVALID", "图片序号须为 0 到 7 之间的整数")
    send(type="api", runId=rid, id=1, method="readMessageAttachment", args=[
        {"view": "staticImages", "kind": "image", "messageId": mid, "index": index}
    ])
    reply = json.loads(sys.stdin.readline())
    if (reply.get("type"), reply.get("runId"), reply.get("id")) != ("api-result", rid, 1):
        raise ReaderError("ATTACHMENT_REPLY_INVALID", "图片读取回执不匹配")
    if not reply.get("ok"):
        send(type="error", runId=rid, error=reply["error"])
        return
    image = decode_image(reply.get("result") or {})
    result = recognize(image, (ctx.get("config") or {}).get("suitMapping"))
    send(type="result", runId=rid, result=result)


def main():
    for line in sys.stdin:
        request = json.loads(line)
        if request.get("type") != "run":
            continue
        try:
            handle(request)
        except ReaderError as exc:
            send(type="error", runId=request["runId"], error={"message": str(exc), "code": exc.code})
        except Exception:
            send(type="error", runId=request["runId"],
                 error={"message": "麻将牌面识别失败", "code": "RECOGNITION_FAILED"})


if __name__ == "__main__":
    main()
