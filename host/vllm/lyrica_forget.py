"""Adds one call to a vLLM server: POST /lyrica/forget drops every cache that
holds what its requests said (prompts on the GPUs and in host memory, pictures
and their encodings). vLLM has the calls, but gives them a route only in its
development mode, which also opens routes that run commands, so that stays off.

A middleware (`--middleware lyrica_forget.Forget`), since it must see every
request: vLLM's prompt cache can't be dropped while a request runs, and its
picture caches fall out of step if one starts meanwhile. So it waits for a
moment with none, and holds new ones for the short time the drop takes.
"""
import asyncio

# How long a call waits for that moment; host-api asks again after it.
WAIT = 60


class Forget:
    def __init__(self, app):
        self.app = app
        self.running = 0
        self.idle = asyncio.Event()
        self.idle.set()
        self.open = asyncio.Event()
        self.open.set()
        self.turn = asyncio.Lock()

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "POST":
            return await self.app(scope, receive, send)
        if scope["path"] == "/lyrica/forget":
            try:
                await asyncio.wait_for(self.forget(scope["app"].state.engine_client), WAIT)
                status = 204
            except asyncio.TimeoutError:
                status = 503
            await send({"type": "http.response.start", "status": status, "headers": []})
            return await send({"type": "http.response.body", "body": b""})
        while not self.open.is_set():
            await self.open.wait()
        self.running += 1
        self.idle.clear()
        try:
            await self.app(scope, receive, send)
        finally:
            self.running -= 1
            if not self.running:
                self.idle.set()

    async def forget(self, engine):
        async with self.turn:
            while True:
                while self.running:
                    await self.idle.wait()
                self.open.clear()
                try:
                    # False while vLLM still lets go of the last request, or copies its prompt to host memory.
                    if await engine.reset_prefix_cache(False, True):
                        await engine.reset_mm_cache()
                        await engine.reset_encoder_cache()
                        return
                finally:
                    self.open.set()
                await asyncio.sleep(0.5)
