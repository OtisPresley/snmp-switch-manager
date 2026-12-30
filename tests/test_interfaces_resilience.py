"""Tests for optional ifXTable walk resilience in features/interfaces.py."""
from __future__ import annotations

import asyncio
import importlib.util
import sys
import types
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

PKG = Path(__file__).resolve().parents[1] / "custom_components" / "snmp_switch_manager"


def _load_modules():
    saved: dict[str, types.ModuleType | None] = {}
    mod_names = [
        "custom_components",
        "custom_components.snmp_switch_manager",
        "custom_components.snmp_switch_manager.const",
        "custom_components.snmp_switch_manager.snmp_compat",
        "custom_components.snmp_switch_manager.helpers",
        "custom_components.snmp_switch_manager.features",
        "custom_components.snmp_switch_manager.features.interfaces",
    ]
    for name in mod_names:
        saved[name] = sys.modules.get(name)

    cc = types.ModuleType("custom_components")
    cc.__path__ = [str(PKG.parent)]
    pkg = types.ModuleType("custom_components.snmp_switch_manager")
    pkg.__path__ = [str(PKG)]
    sys.modules["custom_components"] = cc
    sys.modules["custom_components.snmp_switch_manager"] = pkg

    for name in ("const", "snmp_compat", "helpers"):
        spec = importlib.util.spec_from_file_location(
            f"custom_components.snmp_switch_manager.{name}", PKG / f"{name}.py"
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)

    feat_pkg = types.ModuleType("custom_components.snmp_switch_manager.features")
    feat_pkg.__path__ = [str(PKG / "features")]
    sys.modules["custom_components.snmp_switch_manager.features"] = feat_pkg

    spec = importlib.util.spec_from_file_location(
        "custom_components.snmp_switch_manager.features.interfaces",
        PKG / "features" / "interfaces.py",
    )
    assert spec and spec.loader
    interfaces_mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = interfaces_mod
    spec.loader.exec_module(interfaces_mod)

    loaded = (
        sys.modules["custom_components.snmp_switch_manager.const"],
        sys.modules["custom_components.snmp_switch_manager.snmp_compat"],
        interfaces_mod,
    )
    for name, prev in saved.items():
        if prev is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = prev
    return loaded


const, snmp_compat, interfaces_mod = _load_modules()


def _make_client():
    client = MagicMock()
    client.cache = {}
    client._database = {}
    client._ifhighspeed_unsupported = False
    return client


def test_poll_interfaces_survives_partial_ifxtable_timeout():
    """When optional ifXTable batch fails, individual readable columns still populate."""
    async def _test():
        client = _make_client()

        async def mock_walk_many(*oids):
            if oids == (const.OID_ifIndex, const.OID_ifDescr, const.OID_ifType):
                return (
                    [(f"{const.OID_ifIndex}.1", 1)],
                    [(f"{const.OID_ifDescr}.1", "GigabitEthernet1/0/1")],
                    [(f"{const.OID_ifType}.1", 6)],
                )
            if oids == (const.OID_ifName, const.OID_ifAlias, const.OID_ifConnectorPresent):
                raise snmp_compat.SnmpConnectionError("No SNMP response received before timeout")
            if oids == (
                const.OID_ifAdminStatus,
                const.OID_ifOperStatus,
                const.OID_ifSpeed,
                const.OID_ifHighSpeed,
            ):
                return (
                    [(f"{const.OID_ifAdminStatus}.1", 1)],
                    [(f"{const.OID_ifOperStatus}.1", 1)],
                    [(f"{const.OID_ifSpeed}.1", 1_000_000_000)],
                    [(f"{const.OID_ifHighSpeed}.1", 1000)],
                )
            return [[] for _ in oids]

        async def mock_walk(oid):
            if oid == const.OID_ifName:
                return [(f"{const.OID_ifName}.1", "Gi1/0/1")]
            if oid == const.OID_ifAlias:
                return [(f"{const.OID_ifAlias}.1", "Uplink")]
            if oid == const.OID_ifConnectorPresent:
                raise snmp_compat.SnmpConnectionError("No SNMP response received before timeout")
            return []

        client._async_walk_many = AsyncMock(side_effect=mock_walk_many)
        client._async_walk = AsyncMock(side_effect=mock_walk)

        await interfaces_mod.poll_interfaces(client, dynamic_only=False)

        rec = client.cache["ifTable"][1]
        assert rec["descr"] == "GigabitEthernet1/0/1"
        assert rec["name"] == "Gi1/0/1"
        assert rec["alias"] == "Uplink"
        assert rec["display_name"] == "Gi1/0/1"
        assert rec.get("connector_present") is None

    asyncio.run(_test())


def test_poll_interfaces_survives_full_ifxtable_and_ifhighspeed_timeout():
    """Full ifXTable and ifHighSpeed timeouts fall back to ifDescr/ifSpeed and suppress ifHighSpeed."""
    async def _test():
        client = _make_client()
        walk_many_calls: list[tuple[str, ...]] = []
        walk_calls: list[str] = []

        async def mock_walk_many(*oids):
            walk_many_calls.append(oids)
            if oids == (const.OID_ifIndex, const.OID_ifDescr, const.OID_ifType):
                return (
                    [(f"{const.OID_ifIndex}.1", 1)],
                    [(f"{const.OID_ifDescr}.1", "Port 1")],
                    [(f"{const.OID_ifType}.1", 6)],
                )
            if oids == (const.OID_ifName, const.OID_ifAlias, const.OID_ifConnectorPresent):
                raise snmp_compat.SnmpConnectionError("timeout")
            if oids == (
                const.OID_ifAdminStatus,
                const.OID_ifOperStatus,
                const.OID_ifSpeed,
                const.OID_ifHighSpeed,
            ):
                raise snmp_compat.SnmpConnectionError("timeout")
            if oids == (const.OID_ifAdminStatus, const.OID_ifOperStatus, const.OID_ifSpeed):
                return (
                    [(f"{const.OID_ifAdminStatus}.1", 1)],
                    [(f"{const.OID_ifOperStatus}.1", 1)],
                    [(f"{const.OID_ifSpeed}.1", 100_000_000)],
                )
            return [[] for _ in oids]

        async def mock_walk(oid):
            walk_calls.append(oid)
            if oid in (
                const.OID_ifName,
                const.OID_ifAlias,
                const.OID_ifConnectorPresent,
                const.OID_ifHighSpeed,
            ):
                raise snmp_compat.SnmpConnectionError("timeout")
            return []

        client._async_walk_many = AsyncMock(side_effect=mock_walk_many)
        client._async_walk = AsyncMock(side_effect=mock_walk)

        await interfaces_mod.poll_interfaces(client, dynamic_only=False)

        rec = client.cache["ifTable"][1]
        assert rec["display_name"] == "Port 1"
        assert rec["speed_bps"] == 100_000_000
        assert client._ifhighspeed_unsupported is True

        # Second dynamic poll should skip OID_ifHighSpeed completely.
        walk_many_calls.clear()
        walk_calls.clear()
        await interfaces_mod.poll_interfaces(client, dynamic_only=True)

        assert walk_many_calls == [
            (const.OID_ifAdminStatus, const.OID_ifOperStatus, const.OID_ifSpeed)
        ]
        assert const.OID_ifHighSpeed not in walk_calls

    asyncio.run(_test())


@pytest.mark.parametrize("dynamic_only", [False, True])
def test_poll_interfaces_propagates_core_iftable_timeout(dynamic_only):
    """Core ifTable timeouts must still propagate so unreachable switches fail loudly."""
    async def _test():
        client = _make_client()
        if dynamic_only:
            client.cache["ifTable"] = {1: {"index": 1, "display_name": "Port 1"}}

        client._async_walk_many = AsyncMock(
            side_effect=snmp_compat.SnmpConnectionError("No SNMP response received before timeout")
        )
        client._async_walk = AsyncMock(return_value=[])

        with pytest.raises(snmp_compat.SnmpConnectionError):
            await interfaces_mod.poll_interfaces(client, dynamic_only=dynamic_only)

    asyncio.run(_test())


def test_poll_interfaces_propagates_auth_error_on_optional_ifxtable():
    """SnmpAuthError on optional static ifXTable walk must not be swallowed."""
    async def _test():
        client = _make_client()

        async def mock_walk_many(*oids):
            if oids == (const.OID_ifIndex, const.OID_ifDescr, const.OID_ifType):
                return (
                    [(f"{const.OID_ifIndex}.1", 1)],
                    [(f"{const.OID_ifDescr}.1", "Port 1")],
                    [(f"{const.OID_ifType}.1", 6)],
                )
            if oids == (const.OID_ifName, const.OID_ifAlias, const.OID_ifConnectorPresent):
                raise snmp_compat.SnmpAuthError("Wrong digest")
            return [[] for _ in oids]

        client._async_walk_many = AsyncMock(side_effect=mock_walk_many)
        client._async_walk = AsyncMock(return_value=[])

        with pytest.raises(snmp_compat.SnmpAuthError):
            await interfaces_mod.poll_interfaces(client, dynamic_only=False)

    asyncio.run(_test())


def test_poll_interfaces_propagates_auth_error_on_optional_ifhighspeed():
    """SnmpAuthError on dynamic OID_ifHighSpeed walk must not be swallowed."""
    async def _test():
        client = _make_client()
        client.cache["ifTable"] = {1: {"index": 1, "display_name": "Port 1"}}

        async def mock_walk_many(*oids):
            if oids == (
                const.OID_ifAdminStatus,
                const.OID_ifOperStatus,
                const.OID_ifSpeed,
                const.OID_ifHighSpeed,
            ):
                raise snmp_compat.SnmpConnectionError("timeout")
            if oids == (const.OID_ifAdminStatus, const.OID_ifOperStatus, const.OID_ifSpeed):
                return (
                    [(f"{const.OID_ifAdminStatus}.1", 1)],
                    [(f"{const.OID_ifOperStatus}.1", 1)],
                    [(f"{const.OID_ifSpeed}.1", 100_000_000)],
                )
            return [[] for _ in oids]

        client._async_walk_many = AsyncMock(side_effect=mock_walk_many)
        client._async_walk = AsyncMock(side_effect=snmp_compat.SnmpAuthError("Wrong digest"))

        with pytest.raises(snmp_compat.SnmpAuthError):
            await interfaces_mod.poll_interfaces(client, dynamic_only=True)

    asyncio.run(_test())
