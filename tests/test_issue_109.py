"""Tests for Issue #109: Interface error & discard counters."""
from __future__ import annotations

import json
import sys
import types
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
PKG = ROOT / "custom_components" / "snmp_switch_manager"


def _load_pkg_stubs() -> None:
    """Ensure minimal package & homeassistant stubs are loaded for isolated tests."""
    if "custom_components" not in sys.modules:
        cc = types.ModuleType("custom_components")
        cc.__path__ = [str(ROOT / "custom_components")]
        sys.modules["custom_components"] = cc
    if "custom_components.snmp_switch_manager" not in sys.modules:
        ssm = types.ModuleType("custom_components.snmp_switch_manager")
        ssm.__path__ = [str(PKG)]
        sys.modules["custom_components.snmp_switch_manager"] = ssm

    if "homeassistant" not in sys.modules:
        sys.modules["homeassistant"] = types.ModuleType("homeassistant")
    if "homeassistant.const" not in sys.modules:
        hc = types.ModuleType("homeassistant.const")
        hc.EntityCategory = types.SimpleNamespace(DIAGNOSTIC="diagnostic")
        sys.modules["homeassistant.const"] = hc
    if "homeassistant.core" not in sys.modules:
        hcore = types.ModuleType("homeassistant.core")
        hcore.HomeAssistant = object
        sys.modules["homeassistant.core"] = hcore
    if "homeassistant.components" not in sys.modules:
        sys.modules["homeassistant.components"] = types.ModuleType("homeassistant.components")
    if "homeassistant.components.sensor" not in sys.modules:
        hs = types.ModuleType("homeassistant.components.sensor")
        hs.SensorEntity = type("SensorEntity", (), {})
        hs.SensorStateClass = types.SimpleNamespace(
            TOTAL_INCREASING="total_increasing",
            MEASUREMENT="measurement",
        )
        sys.modules["homeassistant.components.sensor"] = hs
    if "homeassistant.helpers" not in sys.modules:
        sys.modules["homeassistant.helpers"] = types.ModuleType("homeassistant.helpers")
    if "homeassistant.helpers.entity" not in sys.modules:
        he = types.ModuleType("homeassistant.helpers.entity")
        he.DeviceInfo = dict
        sys.modules["homeassistant.helpers.entity"] = he
    if "homeassistant.helpers.update_coordinator" not in sys.modules:
        huc = types.ModuleType("homeassistant.helpers.update_coordinator")
        class _CoordinatorEntity:
            def __init__(self, coordinator):
                self.coordinator = coordinator
        huc.CoordinatorEntity = _CoordinatorEntity
        sys.modules["homeassistant.helpers.update_coordinator"] = huc


@pytest.mark.asyncio
async def test_poll_interface_errors_disabled_clears_cache():
    _load_pkg_stubs()
    from custom_components.snmp_switch_manager.features.interface_errors import poll_interface_errors

    client = MagicMock()
    client._if_errors_options = {"enable_interface_error_sensors": False}
    client.cache = {"interface_errors": {1: {"rx_errors": 5}}}

    await poll_interface_errors(client)
    assert client.cache["if_errors_enabled"] is False
    assert client.cache["interface_errors"] == {}


@pytest.mark.asyncio
async def test_poll_interface_errors_and_discards_with_filters():
    _load_pkg_stubs()
    from custom_components.snmp_switch_manager.features import interface_errors as ie_mod

    client = MagicMock()
    client._if_errors_options = {
        "enable_interface_error_sensors": True,
        "if_errors_mode": "sensors",
        "if_errors_include_discards": True,
        "if_errors_poll_interval": 30,
    }
    client._if_errors_last_poll = None
    client._if_errors_include_starts = ("gi",)
    client._if_errors_include_contains = ()
    client._if_errors_include_ends = ()
    client._if_errors_exclude_starts = ()
    client._if_errors_exclude_contains = ("1/0/2",)
    client._if_errors_exclude_ends = ()
    client._get_vendor.return_value = "Cisco"
    client._get_database_oids.return_value = [
        {
            "oid_in_errors": "1.3.6.1.2.1.2.2.1.14",
            "oid_out_errors": "1.3.6.1.2.1.2.2.1.20",
            "oid_in_discards": "1.3.6.1.2.1.2.2.1.13",
            "oid_out_discards": "1.3.6.1.2.1.2.2.1.19",
        }
    ]
    client.cache = {
        "ifTable": {
            1: {"name": "Gi1/0/1"},
            2: {"name": "Gi1/0/2"},
            3: {"name": "Vlan1"},
        }
    }
    client.engine = object()
    client.auth_data = object()
    client.target = object()
    client.context = object()

    mock_got = {
        "1.3.6.1.2.1.2.2.1.14.1": "3",
        "1.3.6.1.2.1.2.2.1.20.1": "1",
        "1.3.6.1.2.1.2.2.1.13.1": "7",
        "1.3.6.1.2.1.2.2.1.19.1": "0",
    }
    with patch.object(ie_mod, "_do_get_many", new=AsyncMock(return_value=mock_got)) as mock_get:
        await ie_mod.poll_interface_errors(client)

    # Only ifIndex 1 should have been queried (Gi1/0/2 excluded, Vlan1 not included)
    called_oids = mock_get.call_args[0][4]
    assert called_oids == [
        "1.3.6.1.2.1.2.2.1.14.1",
        "1.3.6.1.2.1.2.2.1.20.1",
        "1.3.6.1.2.1.2.2.1.13.1",
        "1.3.6.1.2.1.2.2.1.19.1",
    ]
    assert 1 in client.cache["interface_errors"]
    assert client.cache["interface_errors"][1]["rx_errors"] == 3
    assert client.cache["interface_errors"][1]["tx_errors"] == 1
    assert client.cache["interface_errors"][1]["rx_discards"] == 7
    assert client.cache["interface_errors"][1]["tx_discards"] == 0


def test_interface_error_sensor_entity():
    _load_pkg_stubs()
    if "custom_components.snmp_switch_manager.sensor" not in sys.modules:
        sensor_pkg = types.ModuleType("custom_components.snmp_switch_manager.sensor")
        sensor_pkg.__path__ = [str(PKG / "sensor")]
        sys.modules["custom_components.snmp_switch_manager.sensor"] = sensor_pkg
    from custom_components.snmp_switch_manager.sensor.interface_errors import InterfaceErrorSensor

    coordinator = MagicMock()
    coordinator.data = {
        "ifTable": {1: {"name": "Gi1/0/1", "status": "up"}},
        "interface_errors": {1: {"rx_errors": 12, "tx_errors": 4, "ts": 1234.5}},
        "manufacturer": "Cisco",
        "model": "C3560",
    }
    entry = MagicMock()
    entry.entry_id = "entry123"
    entry.options = {"if_errors_rx_icon": "mdi:alert"}

    sensor = InterfaceErrorSensor(coordinator, entry, 1, "rx_errors", {"name": "Switch"}, "Switch")
    assert sensor._attr_unique_id == "entry123-iferr-1-rx_errors"
    assert sensor.name == "Gi1/0/1 RX Errors"
    assert sensor.native_value == 12
    assert sensor._attr_icon == "mdi:alert"
    assert sensor.extra_state_attributes["if_index"] == 1


def test_counter32_delta_wrap_and_reset():
    _load_pkg_stubs()
    from custom_components.snmp_switch_manager.features.interface_errors import _counter32_delta

    assert _counter32_delta(15, 10) == 5
    # 32-bit wrap when prev is in upper half
    assert _counter32_delta(5, (1 << 32) - 10) == 15
    # Counter reset (e.g. switch reboot) when prev is small
    assert _counter32_delta(2, 50) is None


@pytest.mark.asyncio
async def test_poll_interface_errors_computes_delta_and_rate():
    _load_pkg_stubs()
    from custom_components.snmp_switch_manager.features import interface_errors as ie_mod

    client = MagicMock()
    client._if_errors_options = {
        "enable_interface_error_sensors": True,
        "if_errors_mode": "sensors",
        "if_errors_include_discards": False,
        "if_errors_poll_interval": 30,
    }
    client._if_errors_last_poll = None
    client._if_errors_last = {1: {"ts": 1000.0, "rx_errors": 10, "tx_errors": 5}}
    client._if_errors_include_starts = ()
    client._if_errors_include_contains = ()
    client._if_errors_include_ends = ()
    client._if_errors_exclude_starts = ()
    client._if_errors_exclude_contains = ()
    client._if_errors_exclude_ends = ()
    client._get_vendor.return_value = "Standard"
    client._get_database_oids.return_value = []
    client.cache = {"ifTable": {1: {"name": "Gi1/0/1"}}}
    client.engine = object()
    client.auth_data = object()
    client.target = object()
    client.context = object()

    mock_got = {
        "1.3.6.1.2.1.2.2.1.14.1": "11",
        "1.3.6.1.2.1.2.2.1.20.1": "5",
    }
    with (
        patch.object(ie_mod, "_do_get_many", new=AsyncMock(return_value=mock_got)),
        patch.object(ie_mod.time, "time", return_value=1030.0),
    ):
        await ie_mod.poll_interface_errors(client)

    row = client.cache["interface_errors"][1]
    assert row["rx_errors"] == 11
    assert row["rx_errors_delta"] == 1
    assert row["rx_errors_rate"] == 0.033
    assert row["tx_errors_delta"] == 0
    assert row["tx_errors_rate"] == 0.0


def test_interface_error_rate_sensor_entity():
    _load_pkg_stubs()
    if "custom_components.snmp_switch_manager.sensor" not in sys.modules:
        sensor_pkg = types.ModuleType("custom_components.snmp_switch_manager.sensor")
        sensor_pkg.__path__ = [str(PKG / "sensor")]
        sys.modules["custom_components.snmp_switch_manager.sensor"] = sensor_pkg
    from custom_components.snmp_switch_manager.sensor.interface_errors import InterfaceErrorRateSensor

    coordinator = MagicMock()
    coordinator.data = {
        "ifTable": {1: {"name": "Gi1/0/1", "status": "up"}},
        "interface_errors": {1: {"rx_errors": 11, "rx_errors_delta": 1, "rx_errors_rate": 0.033, "ts": 1030.0}},
        "manufacturer": "Cisco",
        "model": "C3560",
    }
    entry = MagicMock()
    entry.entry_id = "entry123"
    entry.options = {}

    rate_sensor = InterfaceErrorRateSensor(coordinator, entry, 1, "rx_errors", {"name": "Switch"}, "Switch")
    assert rate_sensor._attr_unique_id == "entry123-iferr-1-rx_errors_rate"
    assert rate_sensor.name == "Gi1/0/1 RX Errors Rate"
    assert rate_sensor.native_value == 0.033
    assert rate_sensor.extra_state_attributes["delta"] == 1


def test_database_and_translations_valid():
    db_data = json.loads((PKG / "database" / "interface_errors.json").read_text(encoding="utf-8"))
    assert "interface_errors" in db_data
    first = db_data["interface_errors"][0]
    assert first["oid_in_errors"] == "1.3.6.1.2.1.2.2.1.14"
    assert first["oid_out_errors"] == "1.3.6.1.2.1.2.2.1.20"
    assert "Standard" in first["vendors"]

    for path in (PKG / "translations" / "en.json",):
        data = json.loads(path.read_text(encoding="utf-8"))
        assert "interface_errors" in data["options"]["step"]["manage_interfaces"]["menu_options"]
        assert "interface_errors_oid_override" in data["options"]["step"]
        assert "interface_errors_data_as" in data["selector"]
