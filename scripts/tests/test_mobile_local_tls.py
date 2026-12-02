"""Check pinned mobile development certificates using an offline TLS handshake."""
import importlib.util
import os
import socket
import ssl
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
PYTHON = Path(sys.executable) if importlib.util.find_spec("cryptography") else ROOT / "server-source/server/.venv/bin/python"


class MobileLocalTLSTest(unittest.TestCase):
    @unittest.skipUnless(PYTHON.is_file(), "Install the project's mobile development dependencies")
    def test_strict_handshake_and_renewal_keep_the_trusted_ca(self):
        host = "127.0.0.1"
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            command = [str(PYTHON), str(ROOT / "scripts/prepare_iphone_test.py"), "--platform", "android", "--host", host]
            env = dict(os.environ, AKFES_LOCAL_TLS_DIR=tmp)
            subprocess.run(command, env=env, capture_output=True, check=True)
            pin = (state / "ca.cer").read_bytes()
            client = ssl.create_default_context(cafile=str(state / "ca.pem"))
            client.verify_flags |= ssl.VERIFY_X509_STRICT
            for renew in (False, True):
                with self.subTest(renew=renew):
                    if renew:
                        subprocess.run([*command, "--renew-existing"], env=env, capture_output=True, check=True)
                    self.assertEqual(pin, (state / "ca.cer").read_bytes())
                    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                    server.load_cert_chain(state / "server.pem", state / "server-key.pem")
                    left, right = socket.socketpair()
                    with left, right, ThreadPoolExecutor(max_workers=1) as pool:
                        left.settimeout(5)
                        right.settimeout(5)
                        handshake = pool.submit(server.wrap_socket, left, server_side=True)
                        with client.wrap_socket(right, server_hostname=host) as recipient, handshake.result() as peer:
                            peer.sendall(b"ok")
                            self.assertEqual(recipient.recv(2), b"ok")
