import pytest
from mcp import Client

from conftest import TEST_CATALOG, TOKEN
from tools_server.server import BearerTokenMiddleware, create_server


@pytest.fixture
def server(settings):
    return create_server(settings, TEST_CATALOG)


@pytest.mark.anyio
async def test_offers_one_tool_per_catalog_entry(server):
    async with Client(server) as client:
        assert {t.name for t in (await client.list_tools()).tools} == {"echo_test", "sleep_test", "missing_test"}


@pytest.mark.anyio
async def test_each_listed_tool_says_whether_it_is_installed(server):
    async with Client(server) as client:
        tools = {t.name: t for t in (await client.list_tools()).tools}
    assert tools["echo_test"].meta == {"8rack/installed": True}
    assert tools["missing_test"].meta == {"8rack/installed": False}


@pytest.mark.anyio
async def test_each_listed_tool_carries_the_source_address_when_one_is_set(tmp_path, workspace):
    from tools_server.config import load_settings

    settings = load_settings(
        {"TOOLS_MCP_TOKEN": TOKEN, "TOOLS_WORKSPACE_ROOT": str(workspace), "TOOLS_SOURCE_ADDRESS": "203.0.113.7"},
        env_file=tmp_path / "no.env",
    )
    async with Client(create_server(settings, TEST_CATALOG)) as client:
        tools = {t.name: t for t in (await client.list_tools()).tools}
    assert tools["echo_test"].meta == {"8rack/installed": True, "8rack/source-address": "203.0.113.7"}


@pytest.mark.anyio
async def test_calling_a_tool_runs_it_and_returns_structured_output(server):
    async with Client(server) as client:
        result = await client.call_tool("echo_test", {"args": ["hello"]})
    assert result.structured_content["success"] is True
    assert result.structured_content["stdout"].strip() == "hello"


@pytest.mark.anyio
async def test_a_caller_that_asks_for_progress_gets_the_output_as_it_comes(settings):
    from tools_server.catalog import CommandSpec

    spec = CommandSpec(id="py_test", description="python", executable="python3")
    messages: list[str] = []

    async def on_progress(progress, total, message):
        messages.append(message)

    async with Client(create_server(settings, (spec,))) as client:
        result = await client.call_tool(
            "py_test", {"args": ["-c", "print('hello', flush=True)"]}, progress_callback=on_progress
        )
    assert "".join(messages) == "hello\n"
    assert result.structured_content["stdout"] == "hello\n"


@pytest.mark.anyio
async def test_a_tool_with_no_args_still_runs(server):
    async with Client(server) as client:
        result = await client.call_tool("echo_test", {})
    assert result.structured_content["success"] is True


@pytest.mark.anyio
async def test_a_missing_binary_reaches_the_caller_as_a_tool_error(server):
    async with Client(server) as client:
        result = await client.call_tool("missing_test", {"args": []})
    assert result.is_error
    assert "is not installed" in result.content[0].text


@pytest.mark.anyio
async def test_a_path_escape_is_a_tool_error(server):
    async with Client(server) as client:
        result = await client.call_tool("echo_test", {"args": ["../../etc/passwd"]})
    assert result.is_error
    assert "outside the workspace root" in result.content[0].text


async def call(middleware, headers):
    sent = []

    async def receive():
        return {"type": "http.request", "body": b""}

    async def send(message):
        sent.append(message)

    await middleware({"type": "http", "headers": headers}, receive, send)
    return sent


async def passthrough(scope, receive, send):
    await send({"type": "http.response.start", "status": 200, "headers": []})


@pytest.mark.anyio
@pytest.mark.parametrize(
    "headers",
    [[], [(b"authorization", b"Bearer wrong-token-value-here")], [(b"authorization", TOKEN.encode())]],
)
async def test_requests_without_the_exact_token_get_401(headers):
    sent = await call(BearerTokenMiddleware(passthrough, TOKEN), headers)
    assert sent[0]["status"] == 401


@pytest.mark.anyio
async def test_the_right_token_reaches_the_app():
    sent = await call(BearerTokenMiddleware(passthrough, TOKEN), [(b"authorization", f"Bearer {TOKEN}".encode())])
    assert sent[0]["status"] == 200


@pytest.mark.anyio
async def test_lifespan_events_pass_through_without_a_token():
    seen = []

    async def app(scope, receive, send):
        seen.append(scope["type"])

    await BearerTokenMiddleware(app, TOKEN)({"type": "lifespan"}, None, None)
    assert seen == ["lifespan"]


@pytest.mark.anyio
async def test_write_file_takes_content(settings):
    from tools_server.catalog import default_catalog

    write_file = next(spec for spec in default_catalog() if spec.id == "write_file")
    [tool] = await create_server(settings, (write_file,)).list_tools()
    assert set(tool.input_schema["properties"]) == {"args", "content"}


@pytest.mark.anyio
async def test_write_file_requires_content(settings):
    from tools_server.catalog import default_catalog

    write_file = next(spec for spec in default_catalog() if spec.id == "write_file")
    [tool] = await create_server(settings, (write_file,)).list_tools()
    assert "content" in tool.input_schema.get("required", [])
