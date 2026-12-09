import re

from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import settings


_MESSAGE_BATCH = re.compile(r'/api/conversations/[^/]+/messages/batch/?')


class JsonBodyLimitMiddleware:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope['type'] != 'http':
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        media_type = headers.get('content-type', '').partition(';')[0].strip().lower()
        batch = scope['method'] == 'POST' and _MESSAGE_BATCH.fullmatch(scope['path'])
        if not batch and media_type != 'application/json' and not media_type.endswith('+json'):
            await self.app(scope, receive, send)
            return
        limit = settings.max_message_batch_bytes if batch else settings.MAX_JSON_BODY_BYTES
        length = headers.get('content-length')
        if length is not None:
            try:
                declared = int(length)
                if declared < 0:
                    raise ValueError
            except ValueError:
                await Response(status_code=400)(scope, receive, send)
                return
            if declared > limit:
                await Response(status_code=413)(scope, receive, send)
                return

        received = 0

        async def receive_bounded() -> Message:
            nonlocal received
            message = await receive()
            if message['type'] == 'http.request':
                received += len(message.get('body', b''))
                if received > limit:
                    raise HTTPException(413, 'Request body is too large')
            return message

        await self.app(scope, receive_bounded, send)
