"""Tests for SNMPv1 support (auth mpModel=0, settings, and GETNEXT walk)."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from custom_components.snmp_switch_manager.const import (
    CONF_SNMP_VERSION,
    SNMP_VERSION_V1,
    SNMP_VERSION_V2C,
)
from custom_components.snmp_switch_manager.features.auth import build_auth_data
from custom_components.snmp_switch_manager.helpers import get_snmp_connection_settings
from custom_components.snmp_switch_manager import snmp_compat


def _mp_model(auth) -> int | None:
    val = getattr(auth, "mpModel", None)
    if val is None:
        val = getattr(auth, "message_processing_model", None)
    return val


def test_build_auth_data_snmpv1_uses_mpmodel_0():
    """SNMPv1 must build CommunityData with mpModel=0; v2c uses mpModel=1."""
    auth_v1 = build_auth_data({"version": SNMP_VERSION_V1, "community": "public"})
    assert _mp_model(auth_v1) == 0

    auth_v2c = build_auth_data({"version": SNMP_VERSION_V2C, "community": "public"})
    assert _mp_model(auth_v2c) == 1


def test_get_snmp_connection_settings_preserves_snmpv1():
    """get_snmp_connection_settings must preserve v1 from entry data or options."""
    entry_data = {
        "host": "192.0.2.10",
        "port": 161,
        "community": "public",
        CONF_SNMP_VERSION: SNMP_VERSION_V1,
    }
    settings = get_snmp_connection_settings(entry_data, {})
    assert settings["version"] == SNMP_VERSION_V1

    settings_opt = get_snmp_connection_settings(
        {"host": "192.0.2.10", "port": 161, "community": "public"},
        {CONF_SNMP_VERSION: SNMP_VERSION_V1},
    )
    assert settings_opt["version"] == SNMP_VERSION_V1


def test_bulk_walk_skips_getbulk_for_snmpv1():
    """_do_bulk_walk must skip bulk_cmd and use next_cmd directly for mpModel=0."""
    engine = SimpleNamespace()
    community_v1 = SimpleNamespace(mpModel=0)
    target = SimpleNamespace()
    context = SimpleNamespace()

    next_responses = [
        (None, 0, 0, [("1.3.6.1.2.1.2.2.1.2.1", "eth0")]),
        (None, 0, 0, [("1.3.6.1.2.1.2.2.1.3.1", "6")]),
    ]

    bulk_mock = AsyncMock()
    next_mock = AsyncMock(side_effect=next_responses)

    with (
        patch.object(snmp_compat, "bulk_cmd", bulk_mock),
        patch.object(snmp_compat, "next_cmd", next_mock),
    ):
        result = asyncio.run(
            snmp_compat._do_bulk_walk(
                engine, community_v1, target, context, ["1.3.6.1.2.1.2.2.1.2"]
            )
        )

    assert bulk_mock.call_count == 0
    assert next_mock.call_count == 2
    assert result == {"1.3.6.1.2.1.2.2.1.2": [("1.3.6.1.2.1.2.2.1.2.1", "eth0")]}
