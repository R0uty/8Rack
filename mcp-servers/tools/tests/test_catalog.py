import pytest

from tools_server.catalog import CatalogError, CommandSpec, blocked_arg, default_catalog, validate_catalog


def test_the_default_catalog_is_valid():
    ids = [spec.id for spec in default_catalog()]
    assert len(ids) == len(set(ids))
    for tool in ("nikto", "sqlmap", "dalfox", "wpscan", "naabu", "sslscan", "feroxbuster"):
        assert tool in ids


def test_sqlmap_refuses_the_options_that_reach_the_host_or_dump_data():
    sqlmap = next(spec for spec in default_catalog() if spec.id == "sqlmap")
    for arg in ("--os-shell", "--eval=import os", "--file-read=/etc/passwd", "--dump", "--sql-query=select 1"):
        assert blocked_arg(sqlmap, ["-u", "https://example.com/?id=1", arg]) == arg
    assert blocked_arg(sqlmap, ["-u", "https://example.com/?id=1", "--level", "2"]) is None


def test_naabu_cant_run_nmap_as_a_command():
    naabu = next(spec for spec in default_catalog() if spec.id == "naabu")
    assert blocked_arg(naabu, ["-host", "example.com", "-nmap-cli", "nmap -sV"]) == "-nmap-cli"


def test_an_empty_blocked_argument_is_a_catalog_error():
    with pytest.raises(CatalogError, match="empty blocked argument"):
        validate_catalog((CommandSpec(id="x", description="x", executable="echo", blocked_args=("",)),))
