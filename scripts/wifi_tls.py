"""A Wi-Fi test identity for one Mac address, using the system OpenSSL."""

import fcntl
import hashlib
import ipaddress
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import tempfile
import time


PUBLIC_CERT = Path("share/AKFES Wi-Fi Test CA.cer")
LOCAL_NETWORKS = tuple(map(ipaddress.IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def openssl(*args, data=None):
    return subprocess.run(["/usr/bin/openssl", *args], input=data, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=True, timeout=30).stdout


def reusable(directory, host):
    try:
        public = (directory / PUBLIC_CERT).read_bytes()
        leaf = directory / "server.pem"
        info = openssl("x509", "-in", leaf, "-noout", "-text").decode()
        if not re.search(r"^\s*IP Address:" + re.escape(host) + r"\s*$", info, re.MULTILINE):
            return False
        # Accept exactly the public certificate that will be sent to the friend.
        openssl("verify", "-attime", str(int(time.time()) + 3600), "-purpose", "sslserver",
                "-CAfile", "/dev/stdin", leaf, data=ssl.DER_cert_to_PEM_cert(public).encode())
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(leaf, directory / "server-key.pem")
        return True
    except (OSError, ValueError, subprocess.CalledProcessError):
        return False


def prepare_tls(directory: Path, host: str):
    address = ipaddress.IPv4Address(host)
    if not any(address in network for network in LOCAL_NETWORKS) and host != "127.0.0.1":
        raise ValueError("인증서에는 Mac의 Wi-Fi 사설 IPv4 주소가 필요합니다.")
    directory = Path(directory).resolve()
    directory.mkdir(mode=0o700, exist_ok=True, parents=True)
    directory.chmod(0o700)
    public = directory / PUBLIC_CERT
    public.parent.mkdir(mode=0o700, exist_ok=True)
    with (directory / ".cert.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not reusable(directory, host):
            with tempfile.TemporaryDirectory(dir=directory) as temp:
                stage = Path(temp)
                config = stage / "cert.conf"
                config.write_text(f"""[req]
prompt=no
distinguished_name=dn
[dn]
CN=AKFES Wi-Fi Test {host}
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
nameConstraints=critical,permitted;IP:{host}/255.255.255.255,permitted;DNS:akfes.invalid
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:{host}
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid
""")
                # The issuing key is used twice via stdin and is never written to disk.
                # Even if a mobile platform ignores constraints on trust anchors, the
                # Mac retains only a leaf key, which cannot issue trusted certificates.
                ca_key = openssl("genrsa", "2048")
                ca = stage / "ca.pem"
                openssl("req", "-new", "-x509", "-sha256", "-days", "30", "-config", config,
                        "-extensions", "ca", "-key", "/dev/stdin", "-out", ca, data=ca_key)
                key, leaf = stage / "server-key.pem", stage / "server.pem"
                openssl("genrsa", "-out", key, "2048")
                key.chmod(0o600)
                csr = stage / "server.csr"
                openssl("req", "-new", "-config", config, "-subj", f"/CN={host}", "-key", key, "-out", csr)
                openssl("x509", "-req", "-sha256", "-days", "30", "-set_serial", "0x" + secrets.token_hex(16),
                        "-extfile", config, "-extensions", "leaf", "-in", csr, "-CA", ca,
                        "-CAkey", "/dev/stdin", "-out", leaf, data=ca_key)
                share = stage / PUBLIC_CERT
                share.parent.mkdir()
                openssl("x509", "-in", ca, "-outform", "DER", "-out", share)
                if not reusable(stage, host):
                    raise ValueError("생성한 Wi-Fi 인증서를 검증하지 못했습니다.")
                key.replace(directory / key.name)
                leaf.replace(directory / leaf.name)
                share.replace(public)
        return public, hashlib.sha256(public.read_bytes()).hexdigest()
