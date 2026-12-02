"""Exercise the Wi-Fi HTTPS and WebSocket listener against a loopback friend web fixture."""
import base64
from contextlib import closing
import hashlib
from http.client import HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import select
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
from wifi_tls import prepare_tls


class FriendWeb(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.seen.append(dict(self.headers.items()))
        if self.path == "/ws":
            magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
            accept = base64.b64encode(hashlib.sha1((self.headers["Sec-WebSocket-Key"] + magic).encode()).digest())
            self.protocol_version = "HTTP/1.1"
            self.send_response(101)
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept.decode())
            self.end_headers()
            self.request.settimeout(5)
            if self.rfile.read(8) == b"\x81\x82\x01\x02\x03\x04ni":
                self.wfile.write(b"\x81\x02ok")
            self.close_connection = True
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"friend web")


class WifiCertificateTest(unittest.TestCase):
    def test_scoped_identity_and_only_one_public_share_file(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            public, fingerprint = prepare_tls(directory, "192.168.1.2")
            self.assertEqual(prepare_tls(directory, "192.168.1.2"), (public, fingerprint))
            self.assertEqual(fingerprint, hashlib.sha256(public.read_bytes()).hexdigest())
            self.assertEqual(list(public.parent.iterdir()), [public])
            self.assertEqual({path.name for path in directory.rglob("*") if path.is_file()},
                             {".cert.lock", "server.pem", "server-key.pem", public.name})
            self.assertEqual((directory / "server-key.pem").stat().st_mode & 0o777, 0o600)
            self.assertNotEqual(prepare_tls(directory, "192.168.1.3")[1], fingerprint)
            with self.assertRaises(ValueError):
                prepare_tls(directory, "8.8.8.8")


class WifiProxyTest(unittest.TestCase):
    def test_tls_trust_host_origin_and_realtime(self):
        node = shutil.which("node") or str(SCRIPTS.parent / ".local-test/toolchains/node22/bin/node")
        with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), FriendWeb) as backend:
            backend.seen = []
            threading.Thread(target=backend.serve_forever, daemon=True).start()
            try:
                directory = Path(temp)
                public, _ = prepare_tls(directory, "127.0.0.1")
                context = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert(public.read_bytes()))
                with closing(socket.socket()) as reserve:
                    reserve.bind(("127.0.0.1", 0))
                    port = reserve.getsockname()[1]
                origin = f"https://127.0.0.1:{port}"
                args = [node, SCRIPTS / "wifi_web_proxy.mjs", "127.0.0.1", "32", str(port),
                        str(backend.server_port), directory]
                unsafe_mask = args.copy()
                unsafe_mask[3] = "0.0.0.0"
                self.assertNotEqual(subprocess.run(unsafe_mask, capture_output=True, timeout=5).returncode, 0)
                with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proxy:
                    try:
                        self.assertTrue(select.select([proxy.stdout], [], [], 6)[0])
                        self.assertEqual(proxy.stdout.readline(), b"READY\n")
                        with closing(HTTPSConnection("127.0.0.1", port, context=context, timeout=5)) as client:
                            client.request("GET", "/", headers={"Origin": origin, "X-Forwarded-For": "example",
                                                              "X-Real-IP": "example", "Forwarded": "example"})
                            self.assertEqual(client.getresponse().read(), b"friend web")
                            actual = {k.lower(): v for k, v in backend.seen[-1].items()}
                            self.assertEqual(actual["host"], f"127.0.0.1:{port}")
                            self.assertEqual(actual["origin"], origin)
                            self.assertFalse({"x-forwarded-for", "x-real-ip", "forwarded"} & actual.keys())
                            for headers in [{"Host": "localhost"}, {"Origin": "https://elsewhere.invalid"}]:
                                client.request("GET", "/", headers=headers)
                                response = client.getresponse()
                                self.assertEqual(response.status, 421)
                                response.read()
                        self.assertEqual(len(backend.seen), 1)
                        key = "dGhlIHNhbXBsZSBub25jZQ=="
                        with socket.create_connection(("127.0.0.1", port), timeout=5) as raw, \
                                context.wrap_socket(raw, server_hostname="127.0.0.1") as ws, ws.makefile("rb") as stream:
                            ws.sendall((f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\n"
                                        f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                                        "Sec-WebSocket-Version: 13\r\n\r\n").encode())
                            self.assertIn(b"101 Switching Protocols", stream.readline())
                            headers = []
                            while True:
                                line = stream.readline()
                                if line in (b"\r\n", b""):
                                    break
                                headers.append(line.lower())
                            self.assertIn(b"sec-websocket-accept: s3pplmbitxaq9kygzzhzrbk+xoo=\r\n", headers)
                            ws.sendall(b"\x81\x82\x01\x02\x03\x04ni")
                            self.assertEqual(stream.read(4), b"\x81\x02ok")
                        with socket.create_connection(("127.0.0.1", port), timeout=5) as raw:
                            with self.assertRaises(ssl.SSLCertVerificationError):
                                context.wrap_socket(raw, server_hostname="127.0.0.2")
                    finally:
                        proxy.terminate()
                        proxy.wait(timeout=5)
            finally:
                backend.shutdown()


if __name__ == "__main__":
    unittest.main()
