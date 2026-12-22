"""정답 저장 요청 검사: 서버가 곡 폴더에 쓰는 유일한 길이라, 받아들이는 것과 거절하는 것을 본다."""
import http.client
import json
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import serve  # noqa: E402


class TruthTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.song = Path(tmp.name) / "song"
        self.song.mkdir()
        (self.song / "chart.json").write_text("{}")
        for p in (mock.patch.object(serve, "SONGS", Path(tmp.name)), mock.patch.object(serve.Handler, "log_message")):
            p.start()
            self.addCleanup(p.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, method, body=None, headers={}, path="/api/truth?song=song"):
        c = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            c.request(method, path, body, headers)
            r = c.getresponse()
            return r.status, json.loads(r.read())
        finally:
            c.close()

    def test_저장하고_다시_읽는다(self):
        self.assertEqual(self.request("GET"), (200, None))
        truth = {"segment": [1, 2], "notes": [{"t": 1, "d": 0.5, "midi": 60}]}
        origin = {"Origin": f"http://127.0.0.1:{self.server.server_port}"}
        self.assertEqual(self.request("PUT", json.dumps(truth), origin)[0], 200)
        self.assertEqual(self.request("GET"), (200, truth))
        self.assertEqual({p.name for p in self.song.iterdir()}, {"chart.json", "truth.json"})

    def test_다른_사이트와_틀린_내용은_거절한다(self):
        ok = '{"segment": [1, 2]}'
        self.assertEqual(self.request("PUT", ok, {"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.request("PUT", ok, {"Host": "evil.example"})[0], 403)
        self.assertEqual(self.request("PUT", ok, path="/api/truth?song=..")[0], 404)
        for bad in ("x", "[]", '{"segment": [2, 1]}', '{"segment": [1, 2], "beats": [NaN]}', '{"segment": [1, 2], "x": 1}'):
            self.assertEqual(self.request("PUT", bad)[0], 400, bad)
        self.assertFalse((self.song / "truth.json").exists())


if __name__ == "__main__":
    unittest.main()
