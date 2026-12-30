"""Tests for AdaptiveSnmpTimeout, optional_snmp, and startup retry behavior."""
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
        "homeassistant",
        "homeassistant.core",
        "custom_components",
        "custom_components.snmp_switch_manager",
        "custom_components.snmp_switch_manager.const",
        "custom_components.snmp_switch_manager.snmp_compat",
        "custom_components.snmp_switch_manager.helpers",
        "custom_components.snmp_switch_manager.features",
        "custom_components.snmp_switch_manager.snmp",
    ]
    for name in mod_names:
        saved[name] = sys.modules.get(name)

    ha = types.ModuleType("homeassistant")
    ha.__path__ = []
    ha_core = types.ModuleType("homeassistant.core")
    ha_core.HomeAssistant = type("HomeAssistant", (), {})
    sys.modules["homeassistant"] = ha
    sys.modules["homeassistant.core"] = ha_core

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
        "custom_components.snmp_switch_manager.snmp", PKG / "snmp.py"
    )
    assert spec and spec.loader
    snmp_mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = snmp_mod
    spec.loader.exec_module(snmp_mod)

    loaded = (
        sys.modules["custom_components.snmp_switch_manager.const"],
        sys.modules["custom_components.snmp_switch_manager.snmp_compat"],
        snmp_mod,
    )
    for name, prev in saved.items():
        if prev is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = prev
    return loaded


const, snmp_compat, snmp_mod = _load_modules()


class _Target:
    def __init__(self, timeout: float = 1.5, retries: int = 1) -> None:
        self.timeout = timeout
        self.retries = retries


def test_adaptive_timeout_defaults_and_apply():
    """Default values are 1.5s/1 retry and apply() updates target attributes."""
    ctrl = snmp_compat.AdaptiveSnmpTimeout()
    target = _Target(timeout=99.0, retries=99)

    assert ctrl.timeout == 1.5
    assert ctrl.retries == 1

    ctrl.apply(target)
    assert target.timeout == 1.5
    assert target.retries == 1


def test_adaptive_timeout_multiplicative_backoff_and_caps():
    """Repeated timeouts scale 1.5 -> 2.25 -> 3.38 -> 5.0 and retries 1 -> 2 -> 3."""
    ctrl = snmp_compat.AdaptiveSnmpTimeout()
    target = _Target()

    assert ctrl.record_timeout(target, "192.168.1.36") is True
    assert (ctrl.timeout, ctrl.retries) == (2.25, 2)
    assert (target.timeout, target.retries) == (2.25, 2)

    assert ctrl.record_timeout(target, "192.168.1.36") is True
    assert (ctrl.timeout, ctrl.retries) == (3.38, 3)

    assert ctrl.record_timeout(target, "192.168.1.36") is True
    assert (ctrl.timeout, ctrl.retries) == (5.0, 3)

    assert ctrl.record_timeout(target, "192.168.1.36") is False
    assert (ctrl.timeout, ctrl.retries) == (5.0, 3)


def test_adaptive_timeout_escalates_on_high_rtt_and_resets_streak():
    """Slow successful replies (>= 70% of timeout) escalate timeout proactively."""
    ctrl = snmp_compat.AdaptiveSnmpTimeout()
    target = _Target()

    for _ in range(5):
        ctrl.record_success(0.1, target, "192.168.1.36")
    assert ctrl.timeout == 1.5

    # 1.2s >= 0.7 * 1.5 (1.05s) -> escalate to 1.2 * 1.5 = 1.8s
    ctrl.record_success(1.2, target, "192.168.1.36")
    assert ctrl.timeout == 1.8
    assert target.timeout == 1.8
    assert ctrl._clean_streak == 0


def test_adaptive_timeout_decays_after_clean_streak_including_walk_ticks():
    """Ten clean responses decay timeout toward max(1.5, 4 * ewma_rtt) and step down retries."""
    ctrl = snmp_compat.AdaptiveSnmpTimeout()
    target = _Target()

    ctrl.record_timeout(target, "192.168.1.36")
    ctrl.record_timeout(target, "192.168.1.36")
    assert (ctrl.timeout, ctrl.retries) == (3.38, 3)

    # First 5 fast GET samples seed EWMA well below baseline (0.05s -> floor 1.5s)
    for _ in range(5):
        ctrl.record_success(0.05, target, "192.168.1.36")
    # Next 5 walk ticks (rtt_seconds=None) complete the 10-response streak
    for _ in range(5):
        ctrl.record_success(None, target, "192.168.1.36")

    assert ctrl.ewma_rtt == pytest.approx(0.05)
    assert ctrl.timeout == pytest.approx(round(3.38 * 0.85, 2))
    assert target.timeout == ctrl.timeout

    # Additional clean streaks continue decaying down to floor and retries back to 1
    for _ in range(60):
        ctrl.record_success(None, target, "192.168.1.36")
    assert ctrl.timeout == 1.5
    assert ctrl.retries == 1


def _make_client():
    hass = MagicMock()
    hass.async_add_executor_job = AsyncMock(side_effect=lambda fn, *a: fn(*a))
    client = snmp_mod.SwitchSnmpClient(
        hass,
        "192.168.1.36",
        {"version": "v2c", "community": "public"},
    )
    client.engine = object()
    client.target = _Target()
    client._load_database = MagicMock()
    client._ensure_engine = AsyncMock()
    return client


def test_optional_snmp_suppresses_timeout_escalation_and_auth_error_does_not_backoff(monkeypatch):
    """optional_snmp prevents timeout inflation; SnmpAuthError never triggers backoff."""
    client = _make_client()

    async def timeout_get(*_args, **_kwargs):
        raise snmp_compat.SnmpConnectionError("timeout")

    monkeypatch.setattr(snmp_mod, "_do_get_one", timeout_get)

    with snmp_compat.optional_snmp(client):
        with pytest.raises(snmp_compat.SnmpConnectionError):
            asyncio.run(client._async_get_one("1.3.6.1.2.1.47.1.1.1.1.13"))
    assert (client.adaptive_timeout.timeout, client.adaptive_timeout.retries) == (1.5, 1)

    with pytest.raises(snmp_compat.SnmpConnectionError):
        asyncio.run(client._async_get_one(const.OID_sysDescr))
    assert (client.adaptive_timeout.timeout, client.adaptive_timeout.retries) == (2.25, 2)

    # SnmpAuthError should never inflate timeout/retries further.
    async def auth_err_get(*_args, **_kwargs):
        raise snmp_compat.SnmpAuthError("bad auth")

    monkeypatch.setattr(snmp_mod, "_do_get_one", auth_err_get)
    with pytest.raises(snmp_compat.SnmpAuthError):
        asyncio.run(client._async_get_one(const.OID_sysDescr))
    assert (client.adaptive_timeout.timeout, client.adaptive_timeout.retries) == (2.25, 2)


def test_async_initialize_retries_once_with_adaptive_backoff(monkeypatch):
    """retry_on_timeout=True backs off and succeeds immediately; False fails on first timeout."""
    client = _make_client()
    calls = 0

    async def flaky_get(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise snmp_compat.SnmpConnectionError("timeout")
        return "TP-Link T1500G-8T"

    monkeypatch.setattr(snmp_mod, "_do_get_one", flaky_get)

    asyncio.run(client.async_initialize(retry_on_timeout=True))
    assert calls == 2
    assert (client.adaptive_timeout.timeout, client.adaptive_timeout.retries) == (2.25, 2)

    # Config flow default (retry_on_timeout=False) fails fast on the first timeout.
    client2 = _make_client()

    async def always_timeout(*_args, **_kwargs):
        raise snmp_compat.SnmpConnectionError("timeout")

    monkeypatch.setattr(snmp_mod, "_do_get_one", always_timeout)
    with pytest.raises(snmp_compat.SnmpConnectionError):
        asyncio.run(client2.async_initialize(retry_on_timeout=False))
    assert (client2.adaptive_timeout.timeout, client2.adaptive_timeout.retries) == (2.25, 2)
