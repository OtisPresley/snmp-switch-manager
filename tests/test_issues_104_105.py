"""Tests for Issue #104 (IPv4 route netmask inference) and Issue #105 (device_info vendor firmware/manufacturer preservation)."""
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

    for name in ("ipv4", "device_info"):
        spec = importlib.util.spec_from_file_location(
            f"custom_components.snmp_switch_manager.features.{name}",
            PKG / "features" / f"{name}.py",
        )
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)

    return (
        sys.modules["custom_components.snmp_switch_manager.const"],
        sys.modules["custom_components.snmp_switch_manager.features.ipv4"],
        sys.modules["custom_components.snmp_switch_manager.features.device_info"],
        sys.modules["custom_components.snmp_switch_manager.snmp_compat"],
    )


const, ipv4_mod, device_info_mod, snmp_compat_mod = _load_modules()


# ==============================================================================
# Issue #104 Tests: IPv4 netmask precedence and default route handling
# ==============================================================================

def test_ipv4_existing_mask_not_overwritten_by_routes():
    """Verify that existing masks from ipAdEntNetMask are not overwritten by route inference."""
    async def _test():
        client = MagicMock()
        client.cache = {
            "ifTable": {
                1: {"index": 1, "display_name": "Port 1"},
            }
        }

        # IP 192.168.1.50 has existing /24 mask in ipAdEntNetMask
        # Walk ipAdEntAddr
        # Walk ipAdEntIfIndex
        # Walk ipAdEntNetMask
        # Walk ipAddressIfIndex
        # Walk ospfIfIpAddress
        # Walk routeCol (returns a wider /16 route)
        async def mock_async_walk(oid):
            if oid == const.OID_ipAdEntAddr:
                return [("1.3.6.1.2.1.4.20.1.1.192.168.1.50", "192.168.1.50")]
            elif oid == const.OID_ipAdEntIfIndex:
                return [("1.3.6.1.2.1.4.20.1.2.192.168.1.50", 1)]
            elif oid == const.OID_ipAdEntNetMask:
                return [("1.3.6.1.2.1.4.20.1.3.192.168.1.50", "255.255.255.0")]
            elif oid == const.OID_routeCol:
                # Route entry: inetCidrRouteDestType(1).inetCidrRouteDestLength(4).192.168.0.0.prefixLength(16)...
                return [
                    (f"{const.OID_routeCol}.1.4.192.168.0.0.16.1.1", 1),
                ]
            return []

        client._async_walk = AsyncMock(side_effect=mock_async_walk)

        await ipv4_mod.poll_ipv4(client)

        assert client.cache["ipMask"]["192.168.1.50"] == "255.255.255.0"
        port_rec = client.cache["ifTable"][1]
        assert port_rec["netmask"] == "255.255.255.0"
        assert port_rec["cidr"] == 24
        assert port_rec["ip_cidr_str"] == "192.168.1.50/24"

    asyncio.run(_test())


def test_ipv4_default_route_ignored_for_interface_netmask():
    """Verify that default route 0.0.0.0/0 (bits == 0) does not assign /0 to an interface."""
    async def _test():
        client = MagicMock()
        client.cache = {
            "ifTable": {
                2: {"index": 2, "display_name": "Port 2"},
            }
        }

        # IP 10.0.0.5 discovered via IP-MIB ipAddressIfIndex without legacy ipAdEntNetMask
        # Only default route 0.0.0.0/0 exists in routeCol
        async def mock_async_walk(oid):
            if oid == const.OID_ipAddressIfIndex:
                # Format: OID_ipAddressIfIndex.1.4.10.0.0.5 -> ifIndex 2
                return [(f"{const.OID_ipAddressIfIndex}.1.4.10.0.0.5", 2)]
            elif oid == const.OID_routeCol:
                # Default route: 1.4.0.0.0.0.0... (bits=0)
                return [(f"{const.OID_routeCol}.1.4.0.0.0.0.0.1.1", 1)]
            return []

        client._async_walk = AsyncMock(side_effect=mock_async_walk)

        await ipv4_mod.poll_ipv4(client)

        # Netmask should NOT be inferred as 0.0.0.0 / /0
        assert "10.0.0.5" not in client.cache.get("ipMask", {})
        port_rec = client.cache["ifTable"][2]
        assert port_rec.get("netmask") is None
        assert port_rec.get("cidr") is None
        assert "ip_cidr_str" not in port_rec

    asyncio.run(_test())


def test_ipv4_specific_route_infers_netmask_when_missing():
    """Verify that a specific route prefix (bits > 0) is correctly used when no mask was previously parsed."""
    async def _test():
        client = MagicMock()
        client.cache = {
            "ifTable": {
                3: {"index": 3, "display_name": "Port 3"},
            }
        }

        # IP 172.16.5.2 discovered via ipAddressIfIndex, no ipAdEntNetMask
        # Routes: default route 0.0.0.0/0 and specific route 172.16.5.0/24
        async def mock_async_walk(oid):
            if oid == const.OID_ipAddressIfIndex:
                return [(f"{const.OID_ipAddressIfIndex}.1.4.172.16.5.2", 3)]
            elif oid == const.OID_routeCol:
                return [
                    (f"{const.OID_routeCol}.1.4.0.0.0.0.0.1.1", 1),       # default route /0
                    (f"{const.OID_routeCol}.1.4.172.16.5.0.24.1.1", 1),   # subnet route /24
                ]
            return []

        client._async_walk = AsyncMock(side_effect=mock_async_walk)

        await ipv4_mod.poll_ipv4(client)

        assert client.cache["ipMask"]["172.16.5.2"] == "255.255.255.0"
        port_rec = client.cache["ifTable"][3]
        assert port_rec["netmask"] == "255.255.255.0"
        assert port_rec["cidr"] == 24
        assert port_rec["ip_cidr_str"] == "172.16.5.2/24"

    asyncio.run(_test())


# ==============================================================================
# Issue #105 Tests: Vendor-specific firmware & manufacturer preservation
# ==============================================================================

def test_refresh_device_info_preserves_vendor_firmware_and_mfg():
    """Verify that refresh_device_info does not overwrite vendor-specific firmware or manufacturer with generic parsing."""
    async def _test():
        client = MagicMock()
        # Simulated state after vendor-specific OIDs were fetched (e.g. Cisco CBS350 or Zyxel)
        client.cache = {
            "sysDescr": "GS1900-24, V4.70(AAHI.2), 2022-01-01",
            "model": "GS1900-24",
            "vendor": "Zyxel",
            "manufacturer": "Zyxel Communications Corp.",
            "firmware": "V4.70(AAHI.2)C0",  # More specific vendor firmware from OID
        }
        client._vendor_oids_fetched = True
        client._custom_oid.return_value = None
        client._get_vendor_info.return_value = {"name": "Zyxel", "manufacturer_fallback": "Zyxel"}

        await device_info_mod.refresh_device_info(client)

        # Firmware should remain the vendor-specific value, not generic fallback
        assert client.cache["firmware"] == "V4.70(AAHI.2)C0"
        assert client.cache["manufacturer"] == "Zyxel Communications Corp."

    asyncio.run(_test())


def test_refresh_device_info_generic_fallback_when_cache_empty():
    """Verify that generic sysDescr parsing still populates manufacturer/firmware if cached values are absent."""
    async def _test():
        client = MagicMock()
        client.cache = {
            "sysDescr": "Acme Switch Pro, 1.2.3.4, Built 2026",
            "model": "Switch Pro",
            "vendor": "Unknown",
        }
        client._vendor_oids_fetched = True
        client._custom_oid.return_value = None
        client._get_vendor_info.return_value = {"name": "Unknown"}

        await device_info_mod.refresh_device_info(client)

        # Generic comma-split parsing parses: parts[1] == "1.2.3.4"
        assert client.cache["firmware"] == "1.2.3.4"
        assert client.cache["manufacturer"] == "Acme"

    asyncio.run(_test())


def test_initialize_device_info_marks_vendor_oids_fetched():
    """Verify initialize_device_info sets _vendor_oids_fetched = True."""
    async def _test():
        client = MagicMock()
        client.cache = {}
        client._async_get_one = AsyncMock(return_value="Test Switch, 1.0")
        client._get_vendor = MagicMock(return_value="Standard")
        client._custom_oid = MagicMock(return_value=None)
        client._async_walk = AsyncMock(return_value=[])
        client._get_vendor_info = MagicMock(return_value={"name": "Standard"})
        client._get_database_oids = MagicMock(return_value=[])
        client._vendor_oids_fetched = False

        await device_info_mod.initialize_device_info(client)

        assert client._vendor_oids_fetched is True
        assert client.cache["manufacturer"] is not None

    asyncio.run(_test())


def test_initialize_device_info_survives_entity_mib_timeout():
    """Verify initialize_device_info tolerates SnmpConnectionError on OID_entPhysicalModelName."""
    async def _test():
        client = MagicMock()
        client.cache = {}

        async def mock_get_one(oid):
            if oid == const.OID_sysDescr:
                return "TP-Link T1500G-8T, 2.0.1 Build 20200101"
            if oid == const.OID_sysObjectID:
                return "1.3.6.1.4.1.11863.1.1.1"
            if oid == const.OID_sysName:
                return "T1500G-8T"
            return "12345"

        async def mock_walk(oid):
            if oid == const.OID_entPhysicalModelName:
                raise snmp_compat_mod.SnmpConnectionError("No SNMP response received before timeout")
            return []

        client._async_get_one = AsyncMock(side_effect=mock_get_one)
        client._async_walk = AsyncMock(side_effect=mock_walk)
        client._get_vendor = MagicMock(return_value="Standard")
        client._custom_oid = MagicMock(return_value=None)
        client._get_vendor_info = MagicMock(return_value={"name": "Standard"})
        client._get_database_oids = MagicMock(return_value=[])
        client._vendor_oids_fetched = False

        await device_info_mod.initialize_device_info(client)

        assert client.cache["model"] is None
        assert client.cache["manufacturer"] == "TP-Link"
        assert client.cache["firmware"] == "2.0.1 Build 20200101"
        assert client._vendor_oids_fetched is True

    asyncio.run(_test())


def test_initialize_device_info_propagates_auth_error():
    """Verify initialize_device_info does not swallow SnmpAuthError."""
    import pytest

    async def _test():
        client = MagicMock()
        client.cache = {}
        client._async_get_one = AsyncMock(return_value="Test Switch, 1.0")
        client._async_walk = AsyncMock(side_effect=snmp_compat_mod.SnmpAuthError("Wrong digest"))
        client._get_vendor = MagicMock(return_value="Standard")
        client._custom_oid = MagicMock(return_value=None)
        client._get_vendor_info = MagicMock(return_value={"name": "Standard"})
        client._get_database_oids = MagicMock(return_value=[])

        with pytest.raises(snmp_compat_mod.SnmpAuthError):
            await device_info_mod.initialize_device_info(client)

    asyncio.run(_test())


def test_ipv4_legacy_table_timeout_does_not_fail_poll():
    """Verify poll_ipv4 survives SnmpConnectionError on the legacy ipAdEnt* table."""
    async def _test():
        client = MagicMock()
        client.cache = {"ifTable": {1: {"index": 1, "display_name": "Port 1"}}}

        async def mock_walk(oid):
            if oid == const.OID_ipAdEntAddr:
                raise snmp_compat_mod.SnmpConnectionError("No SNMP response received before timeout")
            return []

        client._async_walk = AsyncMock(side_effect=mock_walk)

        await ipv4_mod.poll_ipv4(client)

        assert "ipIndex" in client.cache or "ifTable" in client.cache

    asyncio.run(_test())
