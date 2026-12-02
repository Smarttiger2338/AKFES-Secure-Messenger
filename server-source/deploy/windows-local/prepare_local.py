import fcntl
import os
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa


root = Path("/run/akfes-local")
root.mkdir(parents=True, exist_ok=True)
private_path = root / "jwt-private.pem"
public_path = root / "jwt-public.pem"

def write_key(path: Path, contents: bytes, mode: int) -> None:
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as temporary:
        try:
            temporary.write(contents)
            temporary.flush()
            os.fsync(temporary.fileno())
            os.fchmod(temporary.fileno(), mode)
            os.replace(temporary.name, path)
        finally:
            Path(temporary.name).unlink(missing_ok=True)


with (root / ".init.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if private_path.exists():
        private_key = serialization.load_pem_private_key(private_path.read_bytes(), password=None)
    else:
        if public_path.exists():
            raise RuntimeError("JWT private key is missing. Restore it from the local key volume backup.")
        private_key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
        write_key(private_path, private_key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
        ), 0o600)

    public_pem = private_key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    if not public_path.exists() or public_path.read_bytes() != public_pem:
        write_key(public_path, public_pem, 0o644)
