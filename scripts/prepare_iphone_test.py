"""Generate a Mac-only development CA, HTTPS leaf, and public Xcode settings."""
import argparse
import base64
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import subprocess
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

ROOT = Path(__file__).resolve().parents[1]
STATE = Path(os.environ.get("AKFES_LOCAL_TLS_DIR", str(ROOT / ".local-test/iphone")))
PORT = int(os.environ.get("AKFES_LOCAL_TLS_PORT", "18443"))
if not 1024 <= PORT <= 65535:
    raise ValueError("Invalid local TLS port")


def write_private(path, data):
    path.write_bytes(data)
    path.chmod(0o600)


def pem_key(key):
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                             serialization.NoEncryption())


def prepare(host, platform="ios", renew_existing=False):
    address = ipaddress.ip_address(host)
    networks = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8")
    if not isinstance(address, ipaddress.IPv4Address) or not any(address in ipaddress.ip_network(n) for n in networks):
        raise ValueError("모바일 로컬 연결에는 Mac의 사설 IPv4 주소가 필요합니다.")
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    STATE.chmod(0o700)
    now = datetime.now(timezone.utc)
    ca_path, ca_key_path = STATE / "ca.pem", STATE / "ca-key.pem"
    if renew_existing and (not ca_path.is_file() or not ca_key_path.is_file()):
        raise ValueError("기존 APK와 연결할 개발 인증서가 없습니다. Android APK를 다시 준비하세요.")
    if ca_path.exists() != ca_key_path.exists():
        raise ValueError("로컬 CA 파일이 불완전합니다. 기존 파일을 확인한 뒤 다시 준비하세요.")
    if ca_path.exists():
        ca = x509.load_pem_x509_certificate(ca_path.read_bytes())
        key = serialization.load_pem_private_key(ca_key_path.read_bytes(), password=None)
        if ca.not_valid_after_utc < now + timedelta(days=8):
            raise ValueError("개발 CA가 만료에 가깝습니다. CA와 앱의 인증서 설정을 함께 갱신해야 합니다.")
        if key.public_key().public_numbers() != ca.public_key().public_numbers():
            raise ValueError("로컬 CA 개인키와 인증서가 일치하지 않습니다.")
    else:
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "AKFES Mac Local Test CA")])
        ca = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject)
              .public_key(key.public_key()).serial_number(x509.random_serial_number())
              .not_valid_before(now - timedelta(minutes=5)).not_valid_after(now + timedelta(days=365))
              .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
              .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
              .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, None, None), critical=True)
              .sign(key, hashes.SHA256()))
        write_private(ca_key_path, pem_key(key))
        write_private(ca_path, ca.public_bytes(serialization.Encoding.PEM))
    der = ca.public_bytes(serialization.Encoding.DER)
    ca_fingerprint = hashlib.sha256(der).hexdigest()
    if renew_existing:
        previous = json.loads((STATE / "connection.json").read_text())
        if (previous.get("host"), previous.get("port"), previous.get("ca_sha256")) != (host, PORT, ca_fingerprint):
            raise ValueError("기존 APK의 연결 주소나 인증서가 달라졌습니다. Android APK를 다시 준비하세요.")
    # Reissue the leaf while retaining the CA already trusted by the app.
    try:
        issuer_id = ca.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value
    except x509.ExtensionNotFound:
        # Early installations pinned a CA without a subject key identifier.
        issuer_id = x509.SubjectKeyIdentifier.from_public_key(ca.public_key())
    server_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    leaf = (x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "AKFES Mac Local Server")]))
            .issuer_name(ca.subject).public_key(server_key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=5))
            .not_valid_after(min(now + timedelta(days=30), ca.not_valid_after_utc))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(issuer_id), critical=False)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(address)]), critical=False)
            .add_extension(x509.KeyUsage(True, False, True, False, False, False, False, None, None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .sign(key, hashes.SHA256()))
    write_private(STATE / "server-key.pem", pem_key(server_key))
    write_private(STATE / "server.pem", leaf.public_bytes(serialization.Encoding.PEM))
    write_private(STATE / "server.cer", leaf.public_bytes(serialization.Encoding.DER))
    write_private(STATE / "ca.cer", der)
    certificate = base64.urlsafe_b64encode(der).decode().rstrip("=")
    identity = ca_fingerprint[:12]
    origin = f"https://{host}:{PORT}"
    lines = ["// Generated by START_IPHONE_TEST.command; contains public connection data only.",
             f"AKFES_API_BASE = https:/$()/{host}:{PORT}", f"AKFES_AUTH_BASE = https:/$()/{host}:{PORT}",
             f"AKFES_WS_BASE = wss:/$()/{host}:{PORT}", f"AKFES_LOCAL_CA_BASE64URL = {certificate}",
             f"AKFES_LOCAL_BUNDLE_IDENTIFIER = io.github.smarttiger2338.akfes.messenger.local.h{identity}"]
    if platform == "ios":
        write_private(STATE / "Connection.xcconfig", ("\n".join(lines) + "\n").encode())
    config = {"host": host, "port": PORT, "origin": origin, "ca_sha256": ca_fingerprint}
    write_private(STATE / "connection.json", (json.dumps(config, indent=2) + "\n").encode())
    print(f"{'Android' if platform == 'android' else 'iPhone'} 연결 주소: {origin}")
    if platform == "ios":
        print("Xcode 실행 구성: AKFESMessenger-LocalPhone")
    print(f"개인키 보관 위치 (공유하지 마세요): {STATE}")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", help="Mac Wi-Fi IPv4; automatically reads en0 when omitted")
    parser.add_argument("--platform", choices=("ios", "android"), default="ios")
    parser.add_argument("--renew-existing", action="store_true", help="Renew a leaf only for the address and CA already configured in the Android APK")
    args = parser.parse_args()
    if args.renew_existing and args.platform != "android":
        parser.error("--renew-existing requires --platform android")
    host = args.host or subprocess.check_output(["/usr/sbin/ipconfig", "getifaddr", "en0"], text=True).strip()
    prepare(host, args.platform, args.renew_existing)
