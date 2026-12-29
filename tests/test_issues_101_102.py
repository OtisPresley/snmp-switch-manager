"""Tests for Issue #101 (Bandwidth attributes mode) and Issue #102 (Temperature invalid_values & range validation)."""
import asyncio
import importlib.util
import sys
import types
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock


PKG = Path(__file__).resolve().parents[1] / "custom_components" / "snmp_switch_manager"


def _load_modules():
    # Stub minimal Home Assistant modules if not installed
    if "homeassistant" not in sys.modules or not hasattr(sys.modules["homeassistant"], "__path__"):
        ha = types.ModuleType("homeassistant")
        ha.__path__ = []
        ha_core = types.ModuleType("homeassistant.core")
        ha_core.callback = lambda f: f
        ha_core.HomeAssistant = type("HomeAssistant", (), {})
        ha_helpers = types.ModuleType("homeassistant.helpers")
        ha_helpers.__path__ = []
        ha_event = types.ModuleType("homeassistant.helpers.event")
        ha_event.async_call_later = lambda *a, **k: (lambda: None)

        ha.core = ha_core
        ha.helpers = ha_helpers
        ha_helpers.event = ha_event

        sys.modules["homeassistant"] = ha
        sys.modules["homeassistant.core"] = ha_core
        sys.modules["homeassistant.helpers"] = ha_helpers
        sys.modules["homeassistant.helpers.event"] = ha_event

    pkg = types.ModuleType("custom_components.snmp_switch_manager")
    pkg.__path__ = [str(PKG)]
    sys.modules["custom_components"] = types.ModuleType("custom_components")
    sys.modules["custom_components.snmp_switch_manager"] = pkg

    for name in ("const", "snmp_compat", "helpers"):
        spec = importlib.util.spec_from_file_location(
            f"custom_components.snmp_switch_manager.{name}", PKG / f"{name}.py"
        )
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)

    # Load feature modules
    feat_pkg = types.ModuleType("custom_components.snmp_switch_manager.features")
    feat_pkg.__path__ = [str(PKG / "features")]
    sys.modules["custom_components.snmp_switch_manager.features"] = feat_pkg

    for name in ("bandwidth", "temperature"):
        spec = importlib.util.spec_from_file_location(
            f"custom_components.snmp_switch_manager.features.{name}",
            PKG / "features" / f"{name}.py",
        )
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)

    return (
        sys.modules["custom_components.snmp_switch_manager.const"],
        sys.modules["custom_components.snmp_switch_manager.features.bandwidth"],
        sys.modules["custom_components.snmp_switch_manager.features.temperature"],
    )


const, bw_mod, temp_mod = _load_modules()


# ==============================================================================
# Issue #101 Tests: Bandwidth attributes mode & cache behavior
# ==============================================================================

def test_bandwidth_attributes_mode_sets_cache():
    """Verify bw_enabled and bw_mode are recorded in cache for attributes mode."""
    async def _test():
        client = MagicMock()
        client.cache = {"bandwidth": {1: {"rx_bps": 1000}}}
        client._bandwidth_options = {
            const.CONF_BW_ENABLE: True,
            const.CONF_BW_MODE: const.BW_MODE_ATTRIBUTES,
            const.CONF_BANDWIDTH_POLL_INTERVAL: 0,
        }
        client._bw_last_poll = None
        client._bw_include_starts = ()
        client._bw_include_contains = ()
        client._bw_include_ends = ()
        client._bw_exclude_starts = ()
        client._bw_exclude_contains = ()
        client._bw_exclude_ends = ()
        client._bw_use_hc = False
        client._bw_last = {}
        client.engine = None
        client.auth_data = None
        client.target = None
        client.context = None

        # Stub snmp_compat._do_get_many to return empty
        bw_mod._do_get_many = AsyncMock(return_value={})

        await bw_mod.poll_bandwidth(client)

        assert client.cache["bw_enabled"] is True
        assert client.cache["bw_mode"] == const.BW_MODE_ATTRIBUTES

    asyncio.run(_test())


def test_bandwidth_disabled_clears_cache_and_sets_flags():
    """When disabled, bw_enabled is False and cache['bandwidth'] is emptied."""
    async def _test():
        client = MagicMock()
        client.cache = {"bandwidth": {1: {"rx_bps": 999999}}}
        client._bandwidth_options = {
            const.CONF_BW_ENABLE: False,
            const.CONF_BW_MODE: const.BW_MODE_ATTRIBUTES,
        }

        await bw_mod.poll_bandwidth(client)

        assert client.cache["bw_enabled"] is False
        assert client.cache["bw_mode"] == const.BW_MODE_ATTRIBUTES
        assert client.cache["bandwidth"] == {}

    asyncio.run(_test())


def test_bandwidth_mode_fallback_to_sensors():
    """When mode is invalid or None, it defaults to BW_MODE_SENSORS."""
    async def _test():
        client = MagicMock()
        client.cache = {}
        client._bandwidth_options = {
            const.CONF_BW_ENABLE: False,
            const.CONF_BW_MODE: None,
        }

        await bw_mod.poll_bandwidth(client)

        assert client.cache["bw_enabled"] is False
        assert client.cache["bw_mode"] == const.BW_MODE_SENSORS

        client._bandwidth_options[const.CONF_BW_MODE] = "invalid_mode"
        await bw_mod.poll_bandwidth(client)
        assert client.cache["bw_mode"] == const.BW_MODE_SENSORS

    asyncio.run(_test())


# ==============================================================================
# Issue #102 Tests: Temperature invalid_values & range validation
# ==============================================================================

def test_parse_temperature_helper():
    """Verify _parse_temperature helper handles invalid_values, bounds, and scale."""
    invalid_set = {65535, -1}

    # Normal valid reading
    assert temp_mod._parse_temperature(35, 1.0, invalid_set) == 35

    # Filter invalid sentinel values
    assert temp_mod._parse_temperature(65535, 1.0, invalid_set) is None
    assert temp_mod._parse_temperature(-1, 1.0, invalid_set) is None

    # Default bounds [-20.0, 100.0]
    assert temp_mod._parse_temperature(-20, 1.0, invalid_set) == -20
    assert temp_mod._parse_temperature(100, 1.0, invalid_set) == 100
    assert temp_mod._parse_temperature(-21, 1.0, invalid_set) is None
    assert temp_mod._parse_temperature(101, 1.0, invalid_set) is None

    # Scaling with rounding
    assert temp_mod._parse_temperature(246, 0.1, invalid_set) == 25
    assert temp_mod._parse_temperature(244, 0.1, invalid_set) == 24
    assert temp_mod._parse_temperature(1200, 0.1, invalid_set) is None  # 120.0 > 100.0

    # Custom range overrides
    assert temp_mod._parse_temperature(110, 1.0, invalid_set, min_temp=-40.0, max_temp=125.0) == 110
    assert temp_mod._parse_temperature(-30, 1.0, invalid_set, min_temp=-40.0, max_temp=125.0) == -30
    assert temp_mod._parse_temperature(-45, 1.0, invalid_set, min_temp=-40.0, max_temp=125.0) is None


def test_poll_temperature_walk_filters_invalid_and_out_of_range():
    """Verify poll_temperature filters invalid_values in table walks."""
    async def _test():
        client = MagicMock()
        client.cache = {}
        client._get_database_oids.return_value = [
            {
                "oid": "1.3.6.1.4.1.25506.2.6.1.1.1.1.12",
                "method": "walk",
                "scale": 1.0,
                "invalid_values": [65535],
            }
        ]

        # Walk returns: sensor 1 is 42C, sensor 2 is 65535 (disconnected), sensor 3 is 150C (out of range)
        client._async_walk = AsyncMock(return_value=[
            ("1.3.6.1.4.1.25506.2.6.1.1.1.1.12.1", 42),
            ("1.3.6.1.4.1.25506.2.6.1.1.1.1.12.2", 65535),
            ("1.3.6.1.4.1.25506.2.6.1.1.1.1.12.3", 150),
        ])

        await temp_mod.poll_temperature(client, "H3C")

        # Only sensor 1 should be retained
        assert client.cache["env_temps_c"] == {1: 42}

    asyncio.run(_test())


def test_poll_temperature_get_filters_invalid_and_out_of_range():
    """Verify poll_temperature filters invalid_values and range in single GET."""
    async def _test():
        client = MagicMock()
        client.cache = {}
        client._get_database_oids.return_value = [
            {
                "oid": "1.3.6.1.4.1.674.10895.5000.2.6132.1.1.43.1.15.1.3.1",
                "method": "get",
                "scale": 1.0,
                "invalid_values": [999],
            }
        ]

        # Test invalid sentinel
        client._async_get_one = AsyncMock(return_value=999)
        await temp_mod.poll_temperature(client, "Dell")
        assert client.cache["env_unit_temp_c"] is None

        # Test out of range
        client._async_get_one = AsyncMock(return_value=120)
        await temp_mod.poll_temperature(client, "Dell")
        assert client.cache["env_unit_temp_c"] is None

        # Test valid reading
        client._async_get_one = AsyncMock(return_value=48)
        await temp_mod.poll_temperature(client, "Dell")
        assert client.cache["env_unit_temp_c"] == 48

    asyncio.run(_test())


# ==============================================================================
# Issue #103 Tests: Database updater includes all DB files
# ==============================================================================

def test_db_updater_includes_all_database_files():
    """Verify DB_FILES in db_updater contains all .json files in database/."""
    if "aiohttp" not in sys.modules:
        sys.modules["aiohttp"] = types.ModuleType("aiohttp")

    # Stub homeassistant modules if needed
    if "homeassistant.helpers.aiohttp_client" not in sys.modules:
        ha_aio = types.ModuleType("homeassistant.helpers.aiohttp_client")
        ha_aio.async_get_clientsession = lambda *a: None
        sys.modules["homeassistant.helpers.aiohttp_client"] = ha_aio

    if "homeassistant.helpers.event" in sys.modules:
        sys.modules["homeassistant.helpers.event"].async_track_time_interval = lambda *a, **k: (lambda: None)

    if "homeassistant.config_entries" not in sys.modules:
        ha_cfg = types.ModuleType("homeassistant.config_entries")
        ha_cfg.ConfigEntry = type("ConfigEntry", (), {})
        sys.modules["homeassistant.config_entries"] = ha_cfg

    spec = importlib.util.spec_from_file_location(
        "custom_components.snmp_switch_manager.db_updater",
        PKG / "db_updater.py",
    )
    db_updater_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(db_updater_mod)

    db_dir = PKG / "database"
    actual_files = sorted([f.name for f in db_dir.glob("*.json")])
    assert sorted(db_updater_mod.DB_FILES) == actual_files
    assert len(db_updater_mod.DB_FILES) == 17
    for required in ("arp.json", "base_mac.json", "fdb.json", "lldp.json"):
        assert required in db_updater_mod.DB_FILES

    # Verify dynamic discovery detects newly added JSON files
    import tempfile
    with tempfile.TemporaryDirectory() as tmpdir:
        test_file = Path(tmpdir) / "custom_topology.json"
        test_file.write_text("{}", encoding="utf-8")
        discovered = db_updater_mod.get_database_files(tmpdir)
        assert "custom_topology.json" in discovered


