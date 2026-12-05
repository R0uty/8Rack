"""The MCP tools (one per catalog entry), and the HTTP app that serves them behind a bearer token.

The bearer-token middleware is identical to the RAG server's (mcp-servers/rag/rag_server/server.py) -
the same constant-time check, the same lifespan pass-through.
"""

from __future__ import annotations

import hmac
import json
from collections.abc import Awaitable, Callable

from mcp.server.mcpserver import Context, MCPServer

from .catalog import CommandSpec, default_catalog, validate_catalog
from .config import Settings
from .runner import CommandResult, resolve_executable, run_command

# The _meta key on each listed tool that says whether its executable is installed on this host. 8Rack's
# setup checklist reads it; it is checked on every list, so installing a tool needs no restart.
INSTALLED_META_KEY = "8rack/installed"
# The address scans from this host leave from (TOOLS_SOURCE_ADDRESS), on every tool when it is set.
SOURCE_ADDRESS_META_KEY = "8rack/source-address"


def _progress_sender(ctx: Context) -> Callable[[str], Awaitable[None]]:
    """Sends a running command's output to the caller as progress notifications, each one's message a
    piece of output in arrival order. A no-op for a caller that didn't ask for progress."""
    sent = 0

    async def send(text: str) -> None:
        nonlocal sent
        sent += 1
        await ctx.report_progress(progress=sent, message=text)

    return send


def _make_handler(spec: CommandSpec, settings: Settings) -> Callable[..., Awaitable[CommandResult]]:
    # `ctx` is filled in by the SDK and left out of the tool's input schema.
    if spec.stdin_param is None:

        async def handler(ctx: Context, args: list[str] | None = None) -> CommandResult:
            return await run_command(spec, args or [], settings, on_output=_progress_sender(ctx))

    else:
        # One extra string parameter, piped to stdin. The SDK builds the tool's input schema from the
        # signature, so it's always named `content` here, whatever stdin_param says. Required: a write
        # with no content would truncate the file to nothing.
        async def handler(ctx: Context, content: str, args: list[str] | None = None) -> CommandResult:
            return await run_command(
                spec, args or [], settings, stdin=content.encode("utf-8"), on_output=_progress_sender(ctx)
            )

    handler.__name__ = spec.id
    return handler


class ToolsServer(MCPServer):
    """An MCPServer whose tool list also says, per tool, whether it is installed here."""

    def __init__(self, catalog: tuple[CommandSpec, ...], source_address: str | None = None) -> None:
        super().__init__(name="8rack-tools", version="0.1.0")
        self._specs = {spec.id: spec for spec in catalog}
        self._source_address = source_address

    async def list_tools(self):
        tools = await super().list_tools()
        for tool in tools:
            spec = self._specs.get(tool.name)
            if spec is not None:
                tool.meta = {**(tool.meta or {}), INSTALLED_META_KEY: resolve_executable(spec) is not None}
                if self._source_address:
                    tool.meta[SOURCE_ADDRESS_META_KEY] = self._source_address
        return tools


def create_server(settings: Settings, catalog: tuple[CommandSpec, ...] = ()) -> MCPServer:
    catalog = catalog or default_catalog()
    validate_catalog(catalog)
    server = ToolsServer(catalog, settings.source_address)
    for spec in catalog:
        # args is the argv after the fixed "<executable> <default_args>" prefix - the server runs the
        # command and returns raw stdout/stderr/exit code; 8Rack already approved it and checked scope.
        server.tool(name=spec.id, description=spec.description)(_make_handler(spec, settings))
    return server


class BearerTokenMiddleware:
    """Rejects any HTTP request without the exact bearer token. Lifespan events pass straight through, so the
    MCP session manager still starts and stops."""

    def __init__(self, app, token: str) -> None:
        self._app = app
        self._expected = f"Bearer {token}".encode()

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http":
            supplied = next((value for name, value in scope["headers"] if name == b"authorization"), b"")
            # Constant-time, so response timing doesn't reveal how much of a guess was right.
            if not hmac.compare_digest(supplied, self._expected):
                body = json.dumps({"error": "Missing or wrong bearer token"}).encode()
                await send(
                    {
                        "type": "http.response.start",
                        "status": 401,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"www-authenticate", b"Bearer"),
                            (b"content-length", str(len(body)).encode()),
                        ],
                    }
                )
                await send({"type": "http.response.body", "body": body})
                return
        await self._app(scope, receive, send)


def create_app(settings: Settings, catalog: tuple[CommandSpec, ...] = ()):
    # Stateless: 8Rack opens a connection per call and needs nothing held between calls. Responses are
    # SSE rather than plain JSON, so a running command's output can reach 8Rack as progress
    # notifications on the call's own response stream before the result. Passing the allowed Host turns
    # on the SDK's Host/Origin check (DNS-rebinding defense), restricted to the name 8Rack connects by - 127.0.0.1 for a loopback bind, or a proxy's
    # public hostname (TOOLS_MCP_ALLOWED_HOST) when a TLS proxy fronts a loopback bind.
    app = create_server(settings, catalog).streamable_http_app(
        stateless_http=True,
        json_response=False,
        host=settings.allowed_host,
    )
    return BearerTokenMiddleware(app, settings.token)
