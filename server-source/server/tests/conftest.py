"""Configure the test database before any router imports create the SQLAlchemy engine."""
import os

os.environ.setdefault("DEBUG", "true")
os.environ["DATABASE_URL"] = os.environ.get("AKFES_TEST_DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("AUTO_CREATE_SCHEMA", "true")
os.environ.setdefault("REQUIRE_FIRST_DEVICE_ARDUINO", "true")
os.environ.setdefault("REQUIRE_DEVICE_POP", "false")
os.environ.setdefault("REDIS_REALTIME_ENABLED", "false")
