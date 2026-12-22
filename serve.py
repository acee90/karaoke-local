#!/usr/bin/env python3
"""노래방 플레이어 로컬 서버.

사용법:
    uv run serve.py [--port 8766]

브라우저에서 http://localhost:8766 을 연다. 이 PC에서만 접속된다.
"""
from __future__ import annotations

import argparse
import errno
import json
import mimetypes
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent
# 곡 폴더 위치는 KARAOKE_SONGS 환경 변수로 바꿀 수 있다 (예: 마운트된 볼륨)
SONGS = Path(os.environ.get("KARAOKE_SONGS") or ROOT / "songs").resolve()
PLAYER = ROOT / "player"
STEMS = {"instrumental": "instrumental.ogg", "vocals": "vocals.ogg"}
KEY_RANGE = range(-12, 13)
LOCAL_HOSTS = {"localhost", "127.0.0.1"}

mimetypes.add_type("audio/ogg", ".ogg")
mimetypes.add_type("text/javascript", ".js")

_shift_locks: dict[Path, threading.Lock] = {}
_shift_locks_guard = threading.Lock()


def list_songs() -> list[dict]:
    out = []
    if not SONGS.is_dir():
        return out
    for d in sorted(SONGS.iterdir()):
        chart = d / "chart.json"
        if not chart.is_file():
            continue
        try:
            c = json.loads(chart.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        out.append({
            "id": d.name,
            "title": c.get("title") or d.name,
            "duration": c.get("duration"),
            "key": c.get("key"),
            "range": c.get("range"),
            "hasVideo": bool((c.get("files") or {}).get("video")),
            "noteCount": len(c.get("notes") or []),
        })
    return out


def song_dir(song_id: str) -> Path | None:
    """곡 ID는 songs/ 바로 아래 폴더 이름이어야 한다."""
    if not song_id or "/" in song_id or "\\" in song_id or song_id in (".", ".."):
        return None
    d = SONGS / song_id
    return d if (d / "chart.json").is_file() else None


def shifted_stem(d: Path, stem: str, key: int) -> Path:
    """키를 key 반음만큼 옮긴 음원. 한 번 만들면 곡 폴더의 cache/에 남는다."""
    src = d / STEMS[stem]
    if key == 0:
        return src
    cache = d / "cache"
    dst = cache / f"{stem}_{key:+d}.ogg"
    with _shift_locks_guard:
        lock = _shift_locks.setdefault(dst, threading.Lock())
    with lock:
        if dst.is_file() and dst.stat().st_mtime >= src.stat().st_mtime:
            return dst
        cache.mkdir(exist_ok=True)
        tmp = cache / f".{dst.name}.tmp.ogg"
        ratio = 2 ** (key / 12)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", str(src),
             "-af", f"rubberband=pitch={ratio:.6f}",
             "-c:a", "libopus", "-b:a", "160k", str(tmp)],
            check=True)
        tmp.replace(dst)
    return dst


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 요청 로그는 조용히
        pass

    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path: Path, cache: bool = False):
        if not path.is_file():
            return self.send_json({"error": "not found"}, 404)
        size = path.stat().st_size
        start, end = 0, size - 1
        status = 200
        rng = self.headers.get("Range")
        if rng and rng.startswith("bytes="):
            try:
                a, b = rng[6:].split(",")[0].split("-")
                if a == "":                       # 끝에서 N바이트
                    start = max(0, size - int(b))
                else:
                    start = int(a)
                    if b:
                        end = min(int(b), size - 1)
                if start > end or start >= size:
                    raise ValueError
                status = 206
            except ValueError:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype == "application/json":
            ctype += "; charset=utf-8"
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Cache-Control", "max-age=3600" if cache else "no-cache")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        try:
            with path.open("rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    chunk = f.read(min(256 * 1024, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def is_local_host(self) -> bool:
        """다른 사이트가 자기 도메인을 127.0.0.1로 돌려 곡을 읽어 가는 것(DNS 리바인딩)을 막는다."""
        host = self.headers.get("Host")
        return host is None or host.rsplit(":", 1)[0].lower() in LOCAL_HOSTS

    def do_GET(self):
        if not self.is_local_host():
            return self.send_json({"error": "forbidden"}, 403)
        url = urlparse(self.path)
        path = unquote(url.path)
        q = parse_qs(url.query)

        if path == "/":
            return self.send_file(PLAYER / "index.html")
        if path == "/api/songs":
            return self.send_json(list_songs())
        if path == "/api/stem":
            d = song_dir(q.get("song", [""])[0])
            stem = q.get("stem", [""])[0]
            try:
                key = int(q.get("key", ["0"])[0])
            except ValueError:
                key = None
            if d is None or stem not in STEMS or key not in KEY_RANGE:
                return self.send_json({"error": "bad request"}, 400)
            try:
                return self.send_file(shifted_stem(d, stem, key))
            except subprocess.CalledProcessError:
                return self.send_json({"error": "키 변경 실패 (ffmpeg rubberband)"}, 500)

        # 정적 파일: /player/..., /songs/<곡>/...
        for prefix, base in (("/player/", PLAYER), ("/songs/", SONGS)):
            if path.startswith(prefix):
                target = (base / path[len(prefix):]).resolve()
                if base.resolve() not in target.parents:
                    break
                # songs/는 git 작업 폴더이기도 하므로 곡 폴더 안의 파일만 내보낸다 (.git 등 제외)
                if base is SONGS and song_dir(target.relative_to(SONGS).parts[0]) is None:
                    break
                # 음원은 캐시하되, 차트는 가사를 다시 붙이면 바뀌므로 매번 확인
                return self.send_file(target, cache=(base is SONGS and target.suffix != ".json"))
        return self.send_json({"error": "not found"}, 404)

    do_HEAD = do_GET


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8766)
    args = ap.parse_args()
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError as e:
        if e.errno != errno.EADDRINUSE:   # 번호가 OS마다 다르다 (리눅스 98, macOS 48)
            raise
        raise SystemExit(
            f"포트 {args.port}이 이미 사용 중입니다. 서버가 이미 켜져 있다면 "
            f"http://localhost:{args.port} 을 열면 되고, 아니면 --port 로 다른 포트를 지정하세요.")
    print(f"노래방 서버: http://localhost:{args.port}  (종료: Ctrl+C)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
