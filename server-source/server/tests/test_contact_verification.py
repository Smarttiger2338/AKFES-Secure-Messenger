import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from redis.exceptions import RedisError, WatchError

from app.models.user import User
from app.routers import profile


@pytest.fixture
def contact(monkeypatch):
    client = MagicMock()
    client.set = AsyncMock(return_value=True)
    client.aclose = AsyncMock()
    tx = client.pipeline.return_value
    tx.__aenter__.return_value = tx
    tx.watch = AsyncMock()
    tx.get = AsyncMock()
    tx.execute = AsyncMock()
    monkeypatch.setattr(profile, 'make_redis_client', lambda **kwargs: client)
    monkeypatch.setattr(profile, 'allow', AsyncMock(return_value=True))
    monkeypatch.setattr(profile, 'record_security_event', AsyncMock())
    db = AsyncMock()
    db.execute.return_value = MagicMock()
    db.execute.return_value.scalar_one_or_none.return_value = None
    user = User(id='test-account', username='test-user', discoverable_by_username=True,
                share_read_receipts=True, share_typing_indicators=True)
    device = SimpleNamespace(device_id='test-device', session_version=2)
    return SimpleNamespace(client=client, tx=tx, db=db, user=user, device=device)


async def issue(contact, monkeypatch, kind='email'):
    delivered = []
    send = profile._send_email if kind == 'email' else profile._send_sms
    monkeypatch.setattr(profile, send.__name__, lambda target, code: delivered.append(code))
    body = profile.ContactStart(kind=kind, target='test@example.invalid' if kind == 'email' else '+12025550123')
    response = await profile.start_contact_verification(body, (contact.user, contact.device), contact.db)
    assert set(response) == {'verification_id', 'expires_in'}
    assert len(delivered) == 1
    record = contact.client.set.await_args.args[1]
    contact.tx.get.return_value = record
    return profile.ContactConfirm(verification_id=response['verification_id'], code=delivered[0]), json.loads(record)


@pytest.mark.asyncio
@pytest.mark.parametrize('debug,kind', [(False, 'email'), (True, 'email'), (True, 'phone')])
async def test_contact_code_is_delivered_out_of_band_and_consumed_once(contact, monkeypatch, debug, kind):
    monkeypatch.setattr(profile.settings, 'DEBUG', debug)
    body, record = await issue(contact, monkeypatch, kind)
    key = 'akfes:contact:' + body.verification_id
    assert record['session_version'] == contact.device.session_version
    assert 'code' not in record
    result = await profile.confirm_contact(body, (contact.user, contact.device), contact.db)
    if kind == 'email':
        assert result.email == record['target'] and result.email_verified
    else:
        assert result.phone_e164 == record['target'] and result.phone_verified
    contact.db.flush.assert_awaited_once_with()
    contact.tx.watch.assert_awaited_once_with(key)
    contact.tx.multi.assert_called_once_with()
    contact.tx.delete.assert_called_once_with(key)
    contact.tx.execute.assert_awaited_once_with()
    contact.tx.set.assert_not_called()
    contact.tx.get.return_value = None
    with pytest.raises(HTTPException, match='Unknown or expired'):
        await profile._consume_contact_verification(contact.client, body, contact.user.id, contact.device)


@pytest.mark.asyncio
@pytest.mark.parametrize('changed', ['user_id', 'device_id', 'session_version', 'legacy'])
async def test_contact_confirmation_requires_issuing_account_device_and_session(contact, monkeypatch, changed):
    body, record = await issue(contact, monkeypatch)
    if changed == 'legacy':
        del record['session_version']
    else:
        record[changed] = 1 if changed == 'session_version' else 'other'
    contact.tx.get.return_value = json.dumps(record)
    with pytest.raises(HTTPException) as denied:
        await profile._consume_contact_verification(contact.client, body, contact.user.id, contact.device)
    assert denied.value.status_code == 400
    contact.tx.multi.assert_not_called()
    contact.tx.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_failed_contact_attempt_reloads_latest_counter_and_preserves_expiry(contact, monkeypatch):
    body, record = await issue(contact, monkeypatch)
    wrong_code = f'{(int(body.code) + 1) % 1_000_000:06d}'
    wrong = body.model_copy(update={'code': wrong_code})
    contact.tx.get.side_effect = [json.dumps(record), json.dumps(dict(record, attempts=4))]
    contact.tx.execute.side_effect = [WatchError(), [True]]
    with pytest.raises(HTTPException, match='Invalid verification code'):
        await profile._consume_contact_verification(contact.client, wrong, contact.user.id, contact.device)
    key, updated = contact.tx.set.call_args.args
    assert key == 'akfes:contact:' + body.verification_id
    assert json.loads(updated)['attempts'] == profile.MAX_CONTACT_ATTEMPTS
    assert contact.tx.set.call_args.kwargs == {'keepttl': True}
    contact.tx.get.side_effect = None
    contact.tx.get.return_value = updated
    with pytest.raises(HTTPException) as exhausted:
        await profile._consume_contact_verification(contact.client, body, contact.user.id, contact.device)
    assert exhausted.value.status_code == 429
    contact.tx.delete.assert_not_called()


@pytest.mark.asyncio
async def test_contact_expiry_during_confirmation_and_store_failure_leave_profile_untouched(contact, monkeypatch):
    body, record = await issue(contact, monkeypatch)
    contact.tx.get.side_effect = [json.dumps(record), None]
    contact.tx.execute.side_effect = WatchError()
    with pytest.raises(HTTPException) as expired:
        await profile.confirm_contact(body, (contact.user, contact.device), contact.db)
    assert expired.value.status_code == 400
    contact.tx.get.side_effect = RedisError()
    with pytest.raises(HTTPException) as unavailable:
        await profile.confirm_contact(body, (contact.user, contact.device), contact.db)
    assert unavailable.value.status_code == 503
    contact.db.flush.assert_not_awaited()
    assert contact.user.email is None and contact.user.email_verified_at is None
