import pytest
from mcp.server.mcpserver.exceptions import ToolError

from tools_server.catalog import CommandSpec
from conftest import TEST_CATALOG
from tools_server.runner import run_command

ECHO, SLEEP, MISSING = TEST_CATALOG


@pytest.mark.anyio
async def test_runs_a_command_and_returns_raw_output(settings):
    result = await run_command(ECHO, ["hello", "world"], settings)
    assert result["success"] is True
    assert result["exitCode"] == 0
    assert result["stdout"].strip() == "hello world"
    assert result["timedOut"] is False
    assert result["command"] == "echo hello world"


@pytest.mark.anyio
async def test_a_missing_binary_is_a_tool_error(settings):
    with pytest.raises(ToolError, match="is not installed"):
        await run_command(MISSING, [], settings)


@pytest.mark.anyio
async def test_a_path_argument_outside_the_workspace_is_refused(settings):
    with pytest.raises(ToolError, match="resolves outside the workspace root"):
        await run_command(ECHO, ["../../etc/passwd"], settings)


@pytest.mark.anyio
async def test_a_tilde_argument_is_refused(settings):
    with pytest.raises(ToolError, match='starts with "~"'):
        await run_command(ECHO, ["~/secrets"], settings)


@pytest.mark.anyio
async def test_non_string_arguments_are_refused(settings):
    with pytest.raises(ToolError, match="must be an array of strings"):
        await run_command(ECHO, [1, 2], settings)  # type: ignore[list-item]


@pytest.mark.anyio
async def test_a_slow_command_times_out_and_is_killed(settings):
    result = await run_command(SLEEP, ["5"], settings)  # timeout_s is 0.3
    assert result["timedOut"] is True
    assert result["success"] is False
    assert "timed out" in result["stderr"]


@pytest.mark.anyio
async def test_a_blocked_argument_is_refused_before_anything_runs(settings):
    spec = CommandSpec(id="echo_blocked", description="echo", executable="echo", blocked_args=("--os-shell",))
    with pytest.raises(ToolError, match='refuses the argument "--os-shell=1"'):
        await run_command(spec, ["-u", "x", "--os-shell=1"], settings)
    result = await run_command(spec, ["--os-shellx"], settings)
    assert result["success"] is True


@pytest.mark.anyio
async def test_write_file_writes_its_content_inside_the_workspace(settings):
    from tools_server.catalog import default_catalog

    write_file = next(spec for spec in default_catalog() if spec.id == "write_file")
    (settings.workspace_root / "notes").mkdir()
    result = await run_command(write_file, ["notes/a.txt"], settings, stdin=b"hi")
    assert result["success"] is True
    assert (settings.workspace_root / "notes" / "a.txt").read_text() == "hi"


@pytest.mark.anyio
async def test_write_file_refuses_a_path_outside(settings):
    from tools_server.catalog import default_catalog

    write_file = next(spec for spec in default_catalog() if spec.id == "write_file")
    with pytest.raises(ToolError, match="resolves outside the workspace root"):
        await run_command(write_file, ["../x"], settings, stdin=b"hi")


@pytest.mark.anyio
@pytest.mark.parametrize(
    "arg",
    ["-o../x", "--output=../x", "-T/etc/passwd", "@/etc/passwd", "-d@/proc/self/environ", "f=@/etc/passwd", "--data-binary=@/etc/x", "f@/etc/hostname", "x@../y"],
)
async def test_an_attached_or_at_path_outside_the_workspace_is_refused(settings, arg):
    with pytest.raises(ToolError, match="resolves outside the workspace root"):
        await run_command(ECHO, [arg], settings)


@pytest.mark.anyio
async def test_urls_and_dns_servers_are_not_paths(settings):
    result = await run_command(ECHO, ["-uhttps://example.com/a", "@8.8.8.8", "https://example.com/?a=@/x", "-silent"], settings)
    assert result["success"] is True


# Prints a line, waits, prints another (on stderr) - no "/" in the code, so path containment leaves it be.
PY = CommandSpec(id="py_test", description="python", executable="python3")
TWO_LINES = "import sys,time; print('first', flush=True); time.sleep(0.6); print('second', file=sys.stderr, flush=True)"


@pytest.mark.anyio
async def test_output_reaches_the_caller_while_the_command_still_runs(settings):
    import time

    seen: list[tuple[float, str]] = []

    async def on_output(text: str) -> None:
        seen.append((time.monotonic(), text))

    result = await run_command(PY, ["-c", TWO_LINES], settings, on_output=on_output)
    finished = time.monotonic()

    assert "".join(text for _, text in seen) == "first\nsecond\n"
    # The first line arrived well before the command ended.
    assert finished - seen[0][0] > 0.4
    # The final result still keeps stdout and stderr apart.
    assert result["stdout"] == "first\n"
    assert result["stderr"] == "second\n"


@pytest.mark.anyio
async def test_live_output_stops_at_the_output_cap(tmp_path, workspace):
    from tools_server.config import load_settings
    from conftest import TOKEN

    settings = load_settings(
        {"TOOLS_MCP_TOKEN": TOKEN, "TOOLS_WORKSPACE_ROOT": str(workspace), "TOOLS_MAX_OUTPUT_BYTES": "1024"},
        env_file=tmp_path / "no.env",
    )
    seen: list[str] = []

    async def on_output(text: str) -> None:
        seen.append(text)

    result = await run_command(PY, ["-c", "print('x' * 5000)"], settings, on_output=on_output)

    assert len("".join(seen)) <= 1024
    assert result["truncated"] is True
