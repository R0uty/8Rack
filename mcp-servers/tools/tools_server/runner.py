"""Runs one catalog command, with no shell, a timeout, output caps and path containment.

8Rack keeps the approval gate, scope check and history; this server just executes an already-approved
command and returns the raw stdout/stderr/exit code 8Rack's parsers need. Argv only - never a shell
string - so there's no quoting/word-splitting to abuse. The server owns path containment for its own
filesystem, because 8Rack's own workspace check is about a different machine.
"""

from __future__ import annotations

import asyncio
import codecs
import os
import shutil
import signal
import time
from pathlib import Path
from collections.abc import Awaitable, Callable
from typing import TypedDict

from mcp.server.mcpserver.exceptions import ToolError

from .catalog import CommandSpec, blocked_arg
from .config import Settings


class CommandResult(TypedDict):
    tool: str
    command: str
    stdout: str
    stderr: str
    exitCode: int | None
    success: bool
    timedOut: bool
    truncated: bool
    executionTimeMs: int


def _looks_like_path(arg: str) -> bool:
    return "/" in arg or arg in {".", ".."}


def _path_candidates(arg: str) -> list[str]:
    """Every part of an argument a tool might open as a file: the argument itself, the value of
    "--opt=value", the value attached to a short option ("-o../x"), and whatever follows curl's "@"
    (read-this-file) marker, as "@file", "-d@file", "name=@file" or "name@file". A URL's own "@" is its
    userinfo or a query value, not a file."""

    values = [arg]
    if arg.startswith("--") and "=" in arg:
        values.append(arg.split("=", 1)[1])
    elif arg.startswith("-") and not arg.startswith("--") and len(arg) > 2:
        values.append(arg[2:])
    for value in list(values):
        if "://" in value:
            continue
        # Whatever follows any "@": "@file", "-d@file", "name=@file", curl's "--variable name@file".
        values.extend(value.split("@")[1:])
    return values


def _assert_args_contained(args: list[str], workspace_root: Path) -> None:
    """Mirrors 8Rack's toolManager path check, for this server's own filesystem. A path-shaped argument
    must resolve inside the workspace; a leading "~" is refused outright (it isn't tilde-expanded here,
    and a tool that expands it itself would read the real home directory)."""

    real_base = Path(os.path.realpath(workspace_root))
    for arg in args:
        if not isinstance(arg, str):
            raise ToolError("every argument must be a string")
        if arg.startswith("~"):
            raise ToolError(f'argument "{arg}" starts with "~" - use an absolute or workspace-relative path instead')
        for value in _path_candidates(arg):
            if value.startswith("~"):
                raise ToolError(f'argument "{arg}" starts with "~" - use an absolute or workspace-relative path instead')
            if not _looks_like_path(value):
                continue
            resolved = Path(os.path.realpath(real_base / value))
            if resolved != real_base and real_base not in resolved.parents:
                raise ToolError(f'argument "{arg}" resolves outside the workspace root ({real_base})')


# Live output goes out in batches: at most this often, or once this much has gathered.
LIVE_FLUSH_INTERVAL_S = 0.5
LIVE_FLUSH_BYTES = 4096

OutputCallback = Callable[[str], Awaitable[None]]


class _LiveOutput:
    """Batches a running command's output (stdout and stderr, in arrival order) for `on_output`, up to
    the same cap as the final result, so a chatty tool can't flood the caller."""

    def __init__(self, on_output: OutputCallback, limit: int) -> None:
        self._on_output = on_output
        self._remaining = limit
        self._pending: list[str] = []
        self._pending_bytes = 0
        # The first output goes out at once; after that, at most once per interval.
        self._last_flush = float("-inf")
        self._timer: asyncio.Task[None] | None = None
        self._decoders: dict[int, codecs.IncrementalDecoder] = {}

    async def add(self, stream_id: int, data: bytes) -> None:
        if self._remaining <= 0:
            return
        data = data[: self._remaining]
        self._remaining -= len(data)
        decoder = self._decoders.setdefault(stream_id, codecs.getincrementaldecoder("utf-8")("replace"))
        text = decoder.decode(data)
        if text:
            self._pending.append(text)
            self._pending_bytes += len(data)
        waited = time.monotonic() - self._last_flush
        if self._pending_bytes >= LIVE_FLUSH_BYTES or waited >= LIVE_FLUSH_INTERVAL_S:
            await self.flush()
        elif self._pending and self._timer is None:
            # Quiet after this: send what's waiting once the interval is up rather than at the next output.
            self._timer = asyncio.create_task(self._flush_later(LIVE_FLUSH_INTERVAL_S - waited))

    async def _flush_later(self, delay: float) -> None:
        await asyncio.sleep(delay)
        self._timer = None
        await self.flush()

    async def close(self) -> None:
        """Sends whatever is left - called once the command has ended."""
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        await self.flush()

    async def flush(self) -> None:
        self._last_flush = time.monotonic()
        if not self._pending:
            return
        text = "".join(self._pending)
        self._pending, self._pending_bytes = [], 0
        try:
            await self._on_output(text)
        except Exception:
            # Live output is a courtesy: a caller that went away mustn't fail the run itself.
            pass


async def _read_stream(stream, buf: bytearray, limit: int, live: _LiveOutput | None) -> None:
    """Reads a pipe to its end, keeping up to `limit` + 1 bytes (enough to know it was cut)."""
    while True:
        chunk = await stream.read(65536)
        if not chunk:
            return
        if len(buf) <= limit:
            buf.extend(chunk[: limit + 1 - len(buf)])
        if live is not None:
            await live.add(id(stream), chunk)


def _truncate(data: bytes, limit: int) -> tuple[str, bool]:
    truncated = len(data) > limit
    return data[:limit].decode("utf-8", "replace"), truncated


def resolve_executable(spec: CommandSpec) -> str | None:
    """The path the tool would run from on this host, or None when it isn't installed."""
    return shutil.which(spec.executable, path=os.environ.get("PATH")) or (
        spec.executable if os.path.isabs(spec.executable) and os.path.exists(spec.executable) else None
    )


async def run_command(
    spec: CommandSpec,
    args: list[str],
    settings: Settings,
    stdin: bytes | None = None,
    on_output: OutputCallback | None = None,
) -> CommandResult:
    if not isinstance(args, list) or any(not isinstance(a, str) for a in args):
        raise ToolError("arguments must be an array of strings")

    refused = blocked_arg(spec, args)
    if refused is not None:
        raise ToolError(f'the "{spec.id}" tool refuses the argument "{refused}" on this server')
    _assert_args_contained(args, settings.workspace_root)

    executable = resolve_executable(spec)
    if executable is None:
        raise ToolError(f'the "{spec.id}" tool\'s executable ("{spec.executable}") is not installed on the scanning host')

    argv = [executable, *spec.default_args, *args]
    command = " ".join([spec.executable, *spec.default_args, *args])
    timeout = spec.timeout_s if spec.timeout_s is not None else settings.command_timeout_s

    started = time.monotonic()
    # New session so the whole process tree can be killed on timeout or when the client goes away -
    # as 8Rack's toolExecutor does. stdin is closed unless the tool takes content (write_file), so a
    # tool waiting on input can't hang forever.
    proc = await asyncio.create_subprocess_exec(
        *argv,
        cwd=str(settings.workspace_root),
        stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )

    live = _LiveOutput(on_output, settings.max_output_bytes) if on_output is not None else None
    stdout_buf = bytearray()
    stderr_buf = bytearray()

    async def feed() -> None:
        if stdin is not None and proc.stdin is not None:
            proc.stdin.write(stdin)
            try:
                await proc.stdin.drain()
            finally:
                proc.stdin.close()

    async def collect() -> None:
        await asyncio.gather(
            feed(),
            _read_stream(proc.stdout, stdout_buf, settings.max_output_bytes, live),
            _read_stream(proc.stderr, stderr_buf, settings.max_output_bytes, live),
        )
        await proc.wait()

    timed_out = False
    try:
        try:
            await asyncio.wait_for(collect(), timeout=timeout)
        except asyncio.TimeoutError:
            timed_out = True
            _kill_group(proc)
            await proc.wait()
    except asyncio.CancelledError:
        # 8Rack aborted the request (cancel/disconnect) - kill the tree rather than orphan it.
        _kill_group(proc)
        if live is not None and live._timer is not None:
            live._timer.cancel()
        raise
    if live is not None:
        await live.close()
    stdout, stderr = bytes(stdout_buf), bytes(stderr_buf)

    out_text, out_trunc = _truncate(stdout or b"", settings.max_output_bytes)
    err_text, err_trunc = _truncate(stderr or b"", settings.max_output_bytes)
    exit_code = proc.returncode
    if timed_out:
        err_text = f"{err_text}\n(command timed out after {timeout:g}s)".lstrip("\n")

    return CommandResult(
        tool=spec.id,
        command=command,
        stdout=out_text,
        stderr=err_text,
        exitCode=exit_code,
        success=(exit_code == 0) and not timed_out,
        timedOut=timed_out,
        truncated=out_trunc or err_trunc,
        executionTimeMs=round((time.monotonic() - started) * 1000),
    )


def _kill_group(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        try:
            proc.kill()
        except ProcessLookupError:
            pass
