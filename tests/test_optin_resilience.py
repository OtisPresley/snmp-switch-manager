"""Tests for opt-in feature resilience (bandwidth, errors, PoE, environmental)."""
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
        "custom_components.snmp_switch_manager.features.bandwidth",
        "custom_components.snmp_switch_manager.features.interface_errors",
        "custom_components.snmp_switch_manager.features.poe",
        "custom_components.snmp_switch_manager.features.cpu",
        "custom_components.snmp_switch_manager.features.memory",
        "custom_components.snmp_switch_manager.features.power",
        "custom_components.snmp_switch_manager.features.temperature",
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

    loaded_feats = {}
    for name in (
        "bandwidth",
        "interface_errors",
        "poe",
        "cpu",
        "memory",
        "power",
        "temperature",
    ):
        spec = importlib.util.spec_from_file_location(
            f"custom_components.snmp_switch_manager.features.{name}",
            PKG / "features" / f"{name}.py",
        )
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
        loaded_feats[name] = mod

    result = (
        sys.modules["custom_components.snmp_switch_manager.const"],
        sys.modules["custom_components.snmp_switch_manager.snmp_compat"],
        loaded_feats,
    )
    for name, prev in saved.items():
        if prev is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = prev
    return result


const, snmp_compat, feats = _load_modules()


def test_bandwidth_falls_back_to_display_name_and_descr_when_ifname_missing(monkeypatch):
    """When ifName is absent, poll_bandwidth selects ports using display_name/descr."""
    bw_mod = feats["bandwidth"]
    client = MagicMock()
    client.cache = {
        "ifTable": {
            1: {"display_name": "Port 1"},
            2: {"descr": "GigabitEthernet2"},
        }
    }
    client._bandwidth_options = {
        const.CONF_BW_ENABLE: True,
        const.CONF_BW_MODE: const.BW_MODE_SENSORS,
        const.CONF_BANDWIDTH_POLL_INTERVAL: 0,
    }
    client._bw_last_poll = None
    client._bw_include_starts = ()
    client._bw_include_contains = ()
    client._bw_include_ends = ()
    client._bw_exclude_starts = ()
    client._bw_exclude_contains = ()
    client._bw_exclude_ends = ()
    client._bw_use_hc = True
    client._bw_last = {}
    client.engine = object()
    client.auth_data = object()
    client.target = object()
    client.context = object()

    mock_get = AsyncMock(
        return_value={
            f"{const.OID_ifHCInOctets}.1": "100",
            f"{const.OID_ifHCOutOctets}.1": "200",
            f"{const.OID_ifHCInOctets}.2": "300",
            f"{const.OID_ifHCOutOctets}.2": "400",
        }
    )
    monkeypatch.setattr(bw_mod, "_do_get_many", mock_get)

    asyncio.run(bw_mod.poll_bandwidth(client))

    queried_oids = mock_get.call_args[0][4]
    assert f"{const.OID_ifHCInOctets}.1" in queried_oids
    assert f"{const.OID_ifHCInOctets}.2" in queried_oids
    assert set(client.cache["bandwidth"].keys()) == {1, 2}


def test_interface_errors_falls_back_to_display_name_and_descr_when_ifname_missing(monkeypatch):
    """When ifName is absent, poll_interface_errors selects ports using display_name/descr."""
    ie_mod = feats["interface_errors"]
    client = MagicMock()
    client.cache = {
        "ifTable": {
            1: {"display_name": "Port 1"},
            2: {"descr": "GigabitEthernet2"},
        }
    }
    client._if_errors_options = {
        const.CONF_IF_ERRORS_ENABLE: True,
        const.CONF_IF_ERRORS_MODE: const.IF_ERRORS_MODE_SENSORS,
        const.CONF_IF_ERRORS_INCLUDE_DISCARDS: False,
        const.CONF_IF_ERRORS_POLL_INTERVAL: 0,
    }
    client._if_errors_last_poll = None
    client._if_errors_include_starts = ()
    client._if_errors_include_contains = ()
    client._if_errors_include_ends = ()
    client._if_errors_exclude_starts = ()
    client._if_errors_exclude_contains = ()
    client._if_errors_exclude_ends = ()
    client._get_vendor.return_value = "Standard"
    client._get_database_oids.return_value = []
    client.engine = object()
    client.auth_data = object()
    client.target = object()
    client.context = object()

    mock_get = AsyncMock(
        return_value={
            f"{const.OID_ifInErrors}.1": "1",
            f"{const.OID_ifOutErrors}.1": "0",
            f"{const.OID_ifInErrors}.2": "2",
            f"{const.OID_ifOutErrors}.2": "3",
        }
    )
    monkeypatch.setattr(ie_mod, "_do_get_many", mock_get)

    asyncio.run(ie_mod.poll_interface_errors(client))

    queried_oids = mock_get.call_args[0][4]
    assert f"{const.OID_ifInErrors}.1" in queried_oids
    assert f"{const.OID_ifInErrors}.2" in queried_oids
    assert set(client.cache["interface_errors"].keys()) == {1, 2}


def test_poll_poe_isolates_single_oid_timeout():
    """Timeouts on optional PoE port walks must not discard budget/used totals."""
    poe_mod = feats["poe"]
    client = MagicMock()
    client.cache = {"vendor": "Standard"}
    client._poe_options = {
        const.CONF_POE_ENABLE: True,
        "poe_control_loops": True,
        const.CONF_POE_POLL_INTERVAL: 0,
    }
    client._poe_last_poll = 0.0
    client.feature_overrides = {}
    client._get_database_oids.return_value = []
    client._get_vendor_info.return_value = {"name": "Standard"}

    async def mock_walk(oid):
        if oid == const.OID_pethMainPsePower:
            return [(f"{const.OID_pethMainPsePower}.1", 120)]
        if oid == const.OID_pethMainPseConsumedPower:
            return [(f"{const.OID_pethMainPseConsumedPower}.1", 30)]
        if oid in (const.OID_pethPsePortActualPower, const.OID_pethPsePortPowerPriority):
            raise snmp_compat.SnmpConnectionError("timeout")
        return []

    client._async_walk = AsyncMock(side_effect=mock_walk)

    asyncio.run(poe_mod.poll_poe(client))

    assert client.cache["poe_budget_total_w"] == 120.0
    assert client.cache["poe_power_used_w"] == 30.0
    assert client.cache["poe_power_available_w"] == 90.0
    assert client.cache["poe_power_mw"] == {}


def test_poll_poe_propagates_auth_error():
    """SnmpAuthError during PoE polling must propagate instead of being swallowed."""
    poe_mod = feats["poe"]
    client = MagicMock()
    client.cache = {"vendor": "Standard"}
    client._poe_options = {const.CONF_POE_ENABLE: True, const.CONF_POE_POLL_INTERVAL: 0}
    client._poe_last_poll = 0.0
    client.feature_overrides = {}
    client._get_database_oids.return_value = []
    client._get_vendor_info.return_value = {"name": "Standard"}
    client._async_walk = AsyncMock(side_effect=snmp_compat.SnmpAuthError("bad auth"))

    with pytest.raises(snmp_compat.SnmpAuthError):
        asyncio.run(poe_mod.poll_poe(client))


def test_poll_cpu_falls_back_to_host_resources_on_vendor_timeout():
    """Vendor CPU OID timeout falls through to HOST-RESOURCES-MIB hrProcessorLoad."""
    cpu_mod = feats["cpu"]
    client = MagicMock()
    client.cache = {}
    client._get_database_oids.return_value = [{"oid": "1.3.6.1.4.1.9999.1", "method": "get"}]
    client._async_get_one = AsyncMock(side_effect=snmp_compat.SnmpConnectionError("timeout"))
    client._async_walk = AsyncMock(return_value=[(f"{const.OID_hrProcessorLoad}.1", 42)])

    asyncio.run(cpu_mod.poll_cpu(client, "TestVendor"))

    assert client.cache["env_cpu_5s"] == 42.0
    assert client.cache["env_cpu_60s"] == 42.0
    assert client.cache["env_cpu_300s"] == 42.0


def test_poll_memory_falls_back_to_host_resources_on_vendor_timeout():
    """Vendor memory OID timeout falls through to HOST-RESOURCES-MIB hrStorageTable."""
    mem_mod = feats["memory"]
    client = MagicMock()
    client.cache = {}
    client._get_database_oids.return_value = [
        {"type": "percentage", "oid": "1.3.6.1.4.1.9999.2", "method": "get"}
    ]
    client._async_get_one = AsyncMock(side_effect=snmp_compat.SnmpConnectionError("timeout"))
    client._async_walk = AsyncMock(
        return_value=[(f"{const.OID_hrStorageType}.1", const.OID_hrStorageRam)]
    )
    client._async_walk_many = AsyncMock(
        return_value=(
            [(f"{const.OID_hrStorageAllocationUnits}.1", 1024)],
            [(f"{const.OID_hrStorageSize}.1", 1000)],
            [(f"{const.OID_hrStorageUsed}.1", 250)],
        )
    )

    asyncio.run(mem_mod.poll_memory(client, "TestVendor"))

    assert client.cache["env_mem_total_kb"] == 1000
    assert client.cache["env_mem_free_kb"] == 750


def test_poll_power_survives_vendor_oid_timeout():
    """Vendor power walk timeout clears env_power_mw without aborting other env polls."""
    power_mod = feats["power"]
    client = MagicMock()
    client.cache = {}
    client._get_database_oids.return_value = [{"oid": "1.3.6.1.4.1.9999.3", "method": "walk"}]
    client._async_walk = AsyncMock(side_effect=snmp_compat.SnmpConnectionError("timeout"))

    asyncio.run(power_mod.poll_power(client, "TestVendor"))

    assert client.cache["env_power_mw"] == {}
    assert client.cache["env_power_mw_total"] == 0.0


def test_poll_temperature_preserves_temps_when_label_walk_times_out():
    """Timeout on optional oid_label walk must preserve already-collected env_temps_c."""
    temp_mod = feats["temperature"]
    client = MagicMock()
    client.cache = {}
    client._get_database_oids.return_value = [
        {
            "oid": "1.3.6.1.4.1.9999.4",
            "oid_label": "1.3.6.1.4.1.9999.5",
            "method": "walk",
            "scale": 1.0,
        }
    ]

    async def mock_walk(oid):
        if oid == "1.3.6.1.4.1.9999.4":
            return [("1.3.6.1.4.1.9999.4.1", 45)]
        if oid == "1.3.6.1.4.1.9999.5":
            raise snmp_compat.SnmpConnectionError("timeout")
        return []

    client._async_walk = AsyncMock(side_effect=mock_walk)

    asyncio.run(temp_mod.poll_temperature(client, "TestVendor"))

    assert client.cache["env_temps_c"] == {1: 45}
