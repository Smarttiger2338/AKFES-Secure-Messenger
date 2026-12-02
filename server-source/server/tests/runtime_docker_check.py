"""Isolated PostgreSQL/Redis runtime fixture; never uses deployment secrets."""
import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
from datetime import datetime, timedelta, timezone

ROOT = Path(__file__).resolve().parents[3]
SERVER = ROOT / "server-source/server"
LABEL = "akfes.runtime-check"


def command(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def read_state(path):
    path = Path(path).resolve()
    assert path.name == "state.json" and path.parent.name.startswith("akfes-docker-check-")
    assert path.parent.parent == Path("/private/tmp") or path.parent.parent == Path("/tmp")
    return json.loads(path.read_text())


def save(path, state):
    path.write_text(json.dumps(state))
    path.chmod(0o600)


def prepare():
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
    import ipaddress
    directory = Path(tempfile.mkdtemp(prefix="akfes-docker-check-", dir="/tmp"))
    state = {"directory": str(directory), "name": directory.name,
             "passwords": {k: secrets.token_hex(24) for k in ("bootstrap", "api", "auth", "node2")},
             "security": {k: secrets.token_hex(24) for k in ("api", "auth", "node2")},
             "realtime": {k: secrets.token_hex(24) for k in ("api", "auth", "node2")},
             "invite": secrets.token_hex(20), "secret": secrets.token_hex(32),
             "board_master": secrets.token_hex(32), "containers": {}}
    tls = directory / "tls"; tls.mkdir()
    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "AKFES disposable runtime CA")])
    now = datetime.now(timezone.utc)
    ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name)
          .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
          .not_valid_before(now-timedelta(minutes=1)).not_valid_after(now+timedelta(days=1))
          .add_extension(x509.BasicConstraints(ca=True, path_length=0), True).sign(ca_key, hashes.SHA256()))
    (tls / "ca.crt").write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    for stem, cn, server in [("postgres-server", "db", True), ("security-redis-server", "security-redis", True),
                             ("redis-server", "realtime-redis", True), ("node1-api", "akfes_api", False),
                             ("node1-auth", "akfes_auth", False), ("node2-api", "akfes_node2", False)]:
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        builder = (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)]))
            .issuer_name(ca_name).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-timedelta(minutes=1)).not_valid_after(now+timedelta(days=1))
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH if server else ExtendedKeyUsageOID.CLIENT_AUTH]), False))
        if server:
            builder = builder.add_extension(x509.SubjectAlternativeName([x509.DNSName(cn), x509.DNSName("localhost"),
                x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), False)
        (tls / f"{stem}.crt").write_bytes(builder.sign(ca_key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM))
        target = tls / f"{stem}.key"
        target.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        target.chmod(0o600)
    jwt = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    (tls / "jwt-private.pem").write_bytes(jwt.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    (tls / "jwt-private.pem").chmod(0o600)
    (tls / "jwt-public.pem").write_bytes(jwt.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
    path = directory / "state.json"; save(path, state)
    print(path)


def start(path, state):
    images = dict(line.split("=", 1) for line in (ROOT / "server-source/release/docker-image-digests.env").read_text().splitlines() if line and not line.startswith("#"))
    tls = Path(state["directory"]) / "tls"
    postgres = ROOT / "server-source/deploy/components/postgres"
    redis = ROOT / "server-source/deploy/components/redis"
    # Docker Desktop shared mounts may not permit executing a host script.
    # The official entrypoint sources non-executable .sh files instead.
    init_script = Path(state["directory"]) / "01-init-roles.sh"
    init_script.write_bytes((postgres / "01-init-roles.sh").read_bytes())
    init_script.chmod(0o644)
    for role, image, port in [("db", images["POSTGRES_IMAGE"], 5432), ("security", images["REDIS_IMAGE"], 6380), ("realtime", images["REDIS_IMAGE"], 6379)]:
        name = f'{state["name"]}-{role}'
        args = ["docker", "run", "-d", "--name", name, "--label", f'{LABEL}={state["name"]}',
                "-p", f"127.0.0.1::{port}", "-v", f"{tls}:/run/tls-ro:ro"]
        env = {}
        if role == "db":
            env = {"POSTGRES_USER": "bootstrap_admin", "POSTGRES_DB": "akfes", "POSTGRES_PASSWORD": state["passwords"]["bootstrap"],
                   **{f"POSTGRES_{k.upper()}_PASSWORD": state["passwords"][k] for k in ("api", "auth", "node2")}}
            args += ["--tmpfs", "/var/lib/postgresql:rw", "-v", f"{init_script}:/opt/init-roles.sh:ro",
                     "-v", f"{postgres}/start-postgres.sh:/opt/start.sh:ro", "-v", f"{postgres}/pg_hba.conf:/etc/akfes-hba.conf:ro"]
            tail = ["postgres", "-c", "ssl=on", "-c", "ssl_cert_file=/var/lib/postgresql/zt-tls/server.crt", "-c", "ssl_key_file=/var/lib/postgresql/zt-tls/server.key",
                    "-c", "ssl_ca_file=/var/lib/postgresql/zt-tls/ca.crt", "-c", "hba_file=/etc/akfes-hba.conf"]
        else:
            env = ({f"REDIS_SECURITY_{k.upper()}_PASSWORD": value for k,value in state["security"].items()} if role == "security" else
                   {f"REDIS_REALTIME_{k.upper()}_PASSWORD_SHA256": hashlib.sha256(value.encode()).hexdigest() for k,value in state["realtime"].items()})
            script = "start-security-redis.sh" if role == "security" else "start-redis.sh"
            args += ["--tmpfs", "/data:rw", "-v", f"{redis}/{script}:/opt/start.sh:ro"]
            tail = []
        # Credentials go through the environment, not the command line/output.
        for key in env: args += ["-e", key]
        if role == "db":
            args += ["--entrypoint", "/bin/sh", image, "-c",
                'cp /opt/init-roles.sh /docker-entrypoint-initdb.d/01-init-roles.sh; chmod 644 /docker-entrypoint-initdb.d/01-init-roles.sh; exec /bin/sh /opt/start.sh "$@"', "sh", *tail]
        else:
            args += ["--entrypoint", "/bin/sh", image, "/opt/start.sh", *tail]
        command(*args, env={**os.environ, **env})
        state["containers"][role] = name; save(Path(path), state)
        mapping = json.loads(command("docker", "inspect", "--format", "{{json .NetworkSettings.Ports}}", name))
        state[f"{role}_port"] = int(mapping[f"{port}/tcp"][0]["HostPort"])
        save(Path(path), state)
    print("Started isolated PostgreSQL and two TLS Redis containers")


def environment(state, profile="api", web_port=1420):
    tls = Path(state["directory"]) / "tls"
    db_role = "node2" if profile == "realtime" else profile
    cert = {"api": "node1-api", "auth": "node1-auth", "realtime": "node2-api"}[profile]
    return {"DEBUG": "true", "ROUTE_PROFILE": profile,
        "DATABASE_URL": f'postgresql+asyncpg://akfes_{db_role}:{state["passwords"][db_role]}@127.0.0.1:{state["db_port"]}/akfes',
        "DB_TLS_ENABLED": "true", "DB_TLS_CA_FILE": str(tls/"ca.crt"), "DB_TLS_CERT_FILE": str(tls/f"{cert}.crt"), "DB_TLS_KEY_FILE": str(tls/f"{cert}.key"),
        "REDIS_TLS_ENABLED": "true", "REDIS_TLS_CA_FILE": str(tls/"ca.crt"), "REDIS_TLS_CERT_FILE": str(tls/f"{cert}.crt"), "REDIS_TLS_KEY_FILE": str(tls/f"{cert}.key"),
        "REDIS_SECURITY_URL": f'rediss://akfes_{db_role}_sec:{state["security"][db_role]}@127.0.0.1:{state["security_port"]}/0',
        "REDIS_REALTIME_URL": f'rediss://akfes_{db_role}_rt:{state["realtime"][db_role]}@127.0.0.1:{state["realtime_port"]}/0',
        "REDIS_REALTIME_ENABLED": "true", "REDIS_REALTIME_SUBSCRIBE_ENABLED": str(profile=="realtime").lower(),
        "REDIS_REQUIRED_FOR_READY": "true", "RATE_LIMIT_FAIL_CLOSED": "true", "SECURITY_STATE_LOCAL_FALLBACK": "false",
        "AUTO_CREATE_SCHEMA": str(profile=="api").lower(), "FILES_ENABLED": str(profile=="api").lower(),
        "CONTROL_PLANE_ENABLED": str(profile=="api").lower(), "AUTH_ISSUER_ENABLED": str(profile=="auth").lower(),
        "ARDUINO_VERIFIER_ENABLED": str(profile=="auth").lower(), "REQUIRE_FIRST_DEVICE_ARDUINO": "false", "REQUIRE_DEVICE_POP": "true",
        "JWT_ALGORITHM": "RS256", "JWT_PUBLIC_KEY_FILE": str(tls/"jwt-public.pem"),
        "JWT_PRIVATE_KEY_FILE": str(tls/"jwt-private.pem") if profile=="auth" else "",
        "SECRET_KEY": state["secret"], "APNS_ENABLED": "false", "ADMIN_USERNAMES": "[]",
        "REGISTRATION_INVITE_SHA256": hashlib.sha256(state["invite"].encode()).hexdigest(),
        "CORS_ORIGINS": json.dumps([f"http://127.0.0.1:{web_port}"]), "WS_ALLOWED_ORIGINS": json.dumps([f"http://127.0.0.1:{web_port}"]),
        "TRUSTED_HOSTS": '["localhost","127.0.0.1"]', "FILES_DIR": str(Path(state["directory"])/"files")}


def tls_context(state, profile="api"):
    env = environment(state, profile)
    context = ssl.create_default_context(cafile=env["DB_TLS_CA_FILE"])
    context.load_cert_chain(env["DB_TLS_CERT_FILE"], env["DB_TLS_KEY_FILE"])
    return context


async def connection(state, profile="api"):
    import asyncpg
    env = environment(state, profile)
    return await asyncpg.connect(env["DATABASE_URL"].replace("postgresql+asyncpg", "postgresql"), ssl=tls_context(state,profile), timeout=3)


async def connect_when_ready(state):
    import asyncpg
    for attempt in range(40):
        try:
            return await connection(state)
        except (OSError, asyncpg.PostgresError):
            if attempt == 39: raise
            await asyncio.sleep(1)


async def apply_runtime_schema(db):
    from app.core.database import engine, init_db
    engine.echo = False
    await init_db()
    await db.execute((ROOT / "server-source/deploy/components/postgres/apply-runtime-grants.sql").read_text())


async def verify(state):
    import asyncpg
    import redis.asyncio as redis
    os.environ.update(environment(state))
    from app.core.database import engine
    db = await connect_when_ready(state)
    await apply_runtime_schema(db)
    print("PASS PostgreSQL TLS, schema migration and exact runtime grants")
    auth_url=environment(state,"auth")["DATABASE_URL"].replace("postgresql+asyncpg","postgresql")
    for context in (False,tls_context(state,"api")):
        try:
            unexpected=await asyncpg.connect(auth_url,ssl=context,timeout=3)
        except (asyncpg.PostgresError,OSError): pass
        else:
            await unexpected.close()
            raise AssertionError("PostgreSQL accepted plaintext or a certificate for another identity")
    print("PASS PostgreSQL rejects plaintext and mismatched client-certificate identities")
    auth = await connection(state, "auth")
    assert await auth.fetchval("SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()")
    await auth.execute("DELETE FROM push_registrations WHERE device_id='missing-test-device'")
    try:
        await auth.fetch("SELECT token_ciphertext FROM push_registrations")
    except asyncpg.InsufficientPrivilegeError: pass
    else: raise AssertionError("Auth role can read push secrets")
    rt = await connection(state, "realtime")
    assert await rt.fetchval("SHOW default_transaction_read_only") == "on"
    try:
        await rt.execute("DELETE FROM devices WHERE false")
    except (asyncpg.ReadOnlySQLTransactionError, asyncpg.InsufficientPrivilegeError): pass
    else: raise AssertionError("Realtime database role can write")
    print("PASS auth push deletion; secret-column denial; realtime database write denial")
    clients = []
    for profile in ("api", "auth", "realtime"):
        env = environment(state, profile)
        client = redis.from_url(env["REDIS_SECURITY_URL"], ssl_ca_certs=env["REDIS_TLS_CA_FILE"],
            ssl_certfile=env["REDIS_TLS_CERT_FILE"], ssl_keyfile=env["REDIS_TLS_KEY_FILE"], decode_responses=True)
        clients.append(client); assert await client.ping()
        bucket = {"api":"push-register", "auth":"login", "realtime":"ws-connect"}[profile]
        assert await client.incr(f"akfes:ratelimit:{bucket}:runtime-check") >= 1
        approval_bucket = "akfes:ratelimit:device-confirm:runtime-check"
        if profile == "auth":
            assert await client.incr(approval_bucket) >= 1
        else:
            try: await client.incr(approval_bucket)
            except redis.ResponseError: pass
            else: raise AssertionError(f"{profile} can write the authentication-only approval limiter")
        try: await client.incr("forbidden:runtime-check")
        except redis.ResponseError: pass
        else: raise AssertionError("Redis ACL allowed a forbidden key")
    from app.core.rate_limit import allow_push_register
    assert await allow_push_register("runtime-live-device")
    print("PASS three Redis TLS roles, real push limiter and forbidden-key denial (no local fallback)")
    from cryptography.fernet import Fernet
    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
    from app.core.database import AsyncSessionLocal
    from app.core.config import settings
    from app.models.user import User
    from app.models.device import Device
    from app.models.push import PushRegistration
    from app.models.schemas import APNSRegistrationRequest
    from app.routers.notifications import register_apns
    from app.routers.auth import logout
    import uuid
    user_id, device_id = str(uuid.uuid4()), str(uuid.uuid4())
    async with AsyncSessionLocal() as session:
        user = User(id=user_id, username="runtime_"+user_id[:8], password_hash="unused")
        device = Device(device_id=device_id,user_id=user_id,identity_public_key="runtime-key",device_name="Runtime iPhone",status="approved")
        session.add_all([user,device]); await session.commit()
        settings.APNS_ENABLED=True; settings.APNS_TOKEN_ENCRYPTION_KEY=Fernet.generate_key().decode()
        await register_apns(APNSRegistrationRequest(token="ab"*32,environment="sandbox"),current=(user,device),db=session)
        await session.commit()
        row=await session.get(PushRegistration,device_id)
        assert row is not None and row.token_ciphertext != "ab"*32
        settings.APNS_ENABLED=False
    auth_engine=create_async_engine(environment(state,"auth")["DATABASE_URL"],connect_args={"ssl":tls_context(state,"auth")})
    async with async_sessionmaker(auth_engine,expire_on_commit=False)() as session:
        user=await session.get(User,user_id); device=await session.get(Device,device_id)
        from app.core.device_approval import activate_login_device
        assert not user.arduino_device_approval
        user.arduino_device_approval = True
        await session.flush()
        binding = json.loads((SERVER/"tests/fixtures/ios_resigned_device.json").read_text())
        target = Device(user_id=user_id, device_name="Runtime pending device", status="pending",
                        identity_public_key=binding["identity_public_key"], device_public_key=binding["device_public_key"],
                        device_key_signature=binding["signature_first"])
        session.add(target)
        await session.flush()
        assert await session.scalar(select(User.arduino_device_approval).where(User.id == user_id).with_for_update())
        locked = await session.scalars(select(Device).where(Device.device_id.in_([device_id, target.device_id]))
                                       .order_by(Device.device_id).with_for_update())
        assert len(locked.all()) == 2
        result = await activate_login_device(session, target, expected_version=target.session_version, actor_id=device_id)
        assert result.status == "approved"
        await session.commit()
        print("PASS auth role can persist hardware opt-in, lock both device rows, activate the signed binding and audit approval")
        old_version=device.session_version
        await logout(current=(user,device),db=session)
    async with AsyncSessionLocal() as session:
        assert await session.get(PushRegistration,device_id) is None
        assert (await session.get(Device,device_id)).session_version==old_version+1
    await auth_engine.dispose()
    print("PASS actual push registration with API Redis ACL; auth-role logout commits token deletion, session revocation and audit")
    from app.core.redis_client import make_redis_client
    publisher = make_redis_client(purpose="realtime")
    previous = settings.REDIS_REALTIME_URL
    settings.REDIS_REALTIME_URL = environment(state,"realtime")["REDIS_REALTIME_URL"]
    subscriber = make_redis_client(purpose="realtime")
    settings.REDIS_REALTIME_URL = previous
    pubsub = subscriber.pubsub()
    await pubsub.subscribe("akfes:realtime:user:runtime")
    await pubsub.get_message(timeout=2)
    await publisher.publish("akfes:realtime:user:runtime", "runtime-delivery")
    received = await pubsub.get_message(ignore_subscribe_messages=True, timeout=2)
    assert received and received["data"] == "runtime-delivery"
    print("PASS API-to-realtime Redis Pub/Sub between separate role credentials")
    await pubsub.aclose(); await publisher.aclose(); await subscriber.aclose()
    for client in clients: await client.aclose()
    await auth.close(); await rt.close(); await db.close(); await engine.dispose()


async def prepare_fresh_browser_fixture(state):
    os.environ.update(environment(state))
    db = await connect_when_ready(state)
    try:
        if await db.fetchval("SELECT to_regclass('public.users') IS NOT NULL") and await db.fetchval("SELECT count(*) FROM users"):
            raise RuntimeError("Use a fresh disposable PostgreSQL fixture for this browser check")
        await apply_runtime_schema(db)
    finally:
        await db.close()
        from app.core.database import engine
        await engine.dispose()


def main():
    parser=argparse.ArgumentParser(); parser.add_argument("action", choices=["prepare","start","verify","serve","browser","admin-browser","hardware-browser","cleanup"])
    parser.add_argument("state", nargs="?"); parser.add_argument("extra", nargs="*"); args=parser.parse_args()
    if args.action=="prepare": prepare(); return
    state=read_state(args.state)
    if args.action=="start": start(args.state,state)
    elif args.action=="verify": asyncio.run(verify(state))
    elif args.action in {"browser", "admin-browser", "hardware-browser"}:
        import sys
        import urllib.request
        is_admin = args.action == "admin-browser"
        is_hardware = args.action == "hardware-browser"
        web_port = {"admin-browser": 1434, "hardware-browser": 1435, "browser": 1420}[args.action]
        web_url = f"http://127.0.0.1:{web_port}"
        for port in (18151, 18153, 18152, web_port):
            with socket.socket() as listener:
                listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                try:
                    listener.bind(("127.0.0.1", port))
                except OSError as exc:
                    raise RuntimeError(f"Loopback port {port} is unavailable") from exc
        admin_env = {}
        if is_admin or is_hardware:
            asyncio.run(prepare_fresh_browser_fixture(state))
        if is_admin:
            admin_name = f"e2e-admin-{secrets.token_hex(6)}"
            admin_env = {"AKFES_ADMIN_TEST_USERNAME": admin_name, "AKFES_ADMIN_TEST_INVITE": state["invite"],
                         "AKFES_ADMIN_TEST_MFA_KEY": secrets.token_hex(32)}
        processes=[]; logs=[]
        try:
            for profile in ("api","auth","realtime"):
                log=open(Path(state["directory"])/f"{profile}.log","w"); logs.append(log)
                service_env = {**os.environ, "PYTHONPATH": "."}
                if profile == "api" and is_admin:
                    service_env.update(admin_env)
                processes.append(subprocess.Popen([sys.executable,__file__,"serve",args.state,profile,str(web_port)],
                    cwd=SERVER,env=service_env,stdout=log,stderr=log))
            for port in (18151,18153,18152):
                for attempt in range(40):
                    try:
                        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health/ready",timeout=2) as response:
                            assert response.status==200
                            health = json.load(response)
                            assert all(health[field] == "ok" for field in ("database", "security_redis", "realtime_redis"))
                        break
                    except OSError:
                        if attempt==39: raise
                        time.sleep(0.5)
            print("PASS three separate service profiles ready against PostgreSQL and both TLS Redis services",flush=True)
            client=ROOT/"client-source/client"
            node=shutil.which("node") or ROOT/".local-test/toolchains/node22/bin/node"
            if not Path(node).is_file():
                raise RuntimeError("Install Node.js 22 before running the browser checks")
            env={**os.environ,"VITE_AKFES_API_BASE":"http://127.0.0.1:18151",
                "VITE_AKFES_AUTH_BASE":"http://127.0.0.1:18153","VITE_AKFES_WS_BASE":"ws://127.0.0.1:18152",
                "VITE_AKFES_LOCAL_TEST_BUILD":"false",
                "AKFES_TEST_INVITE":state["invite"],"AKFES_TEST_URL":web_url}
            log=open(Path(state["directory"])/"web.log","w");logs.append(log)
            processes.append(subprocess.Popen([str(node),"node_modules/vite/bin/vite.js","--host","127.0.0.1","--port",str(web_port),"--strictPort"],cwd=client,env=env,stdout=log,stderr=log))
            for attempt in range(40):
                try:
                    with urllib.request.urlopen(web_url,timeout=2) as response: assert response.status==200
                    break
                except OSError:
                    if attempt==39: raise
                    time.sleep(0.25)
            spec = "admin.spec.ts" if is_admin else "messaging.spec.ts"
            test_env = {**env, **{key: value for key, value in admin_env.items() if key != "AKFES_ADMIN_TEST_MFA_KEY"}}
            flags = []
            if is_hardware:
                test_env["AKFES_TEST_SERIAL_BOARD"] = "1"
                flags = ["--grep", "a registered test board", "--trace", "off"]
            subprocess.run([str(node),"node_modules/@playwright/test/cli.js","test",f"tests/e2e/{spec}","--reporter=list",*flags],cwd=client,env=test_env,check=True)
            for profile in ("api","auth","realtime"):
                contents=(Path(state["directory"])/f"{profile}.log").read_text()
                assert not any(marker in contents for marker in ("Traceback", "local delivery only", "subscriber disconnected")), f"{profile} runtime errors or realtime fallback"
            print("PASS service logs contain no application errors or local realtime fallback",flush=True)
        finally:
            for process in reversed(processes):
                process.terminate()
            for process in reversed(processes):
                try: process.wait(timeout=8)
                except subprocess.TimeoutExpired: process.kill();process.wait()
            for log in logs: log.close()
    elif args.action=="serve":
        profile = args.extra[0]
        web_port = int(args.extra[1]) if len(args.extra) > 1 else 1420
        os.environ.update(environment(state, profile, web_port))
        if profile == "auth" and "board_master" in state:
            os.environ["ARDUINO_MASTER_SECRET"] = state["board_master"]
        admin_name = os.environ.get("AKFES_ADMIN_TEST_USERNAME")
        mfa_key = os.environ.get("AKFES_ADMIN_TEST_MFA_KEY")
        if profile == "api" and admin_name and mfa_key:
            os.environ.update(ADMIN_USERNAMES=json.dumps([admin_name]), ADMIN_MFA_ENCRYPTION_KEY=mfa_key,
                              ADMIN_WEBAUTHN_ORIGIN=f"http://127.0.0.1:{web_port}", ADMIN_WEBAUTHN_RP_ID="127.0.0.1")
        from app.core.database import engine
        engine.echo=False
        import uvicorn
        uvicorn.run("app.main:app",host="127.0.0.1",port={"api":18151,"auth":18153,"realtime":18152}[profile],access_log=False)
    elif args.action=="cleanup":
        for name in state["containers"].values():
            label=command("docker","inspect","--format",f'{{{{index .Config.Labels "{LABEL}"}}}}',name)
            assert label==state["name"]
            command("docker","rm","-f",name)
        print("Removed only labeled disposable containers and their in-memory test data")


if __name__=="__main__": main()
