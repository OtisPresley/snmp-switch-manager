"""Tests for Lovelace card registration via add_extra_js_url."""

from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
import sys
import types
from unittest.mock import AsyncMock, MagicMock

COMPONENT_DIR = (
    Path(__file__).resolve().parents[1] / "custom_components" / "snmp_switch_manager"
)
PKG_NAME = "custom_components.snmp_switch_manager"


def _run_register_frontend(get_integration: AsyncMock) -> tuple[MagicMock, MagicMock, MagicMock]:
    """Run async_register_frontend with stubbed Home Assistant modules."""
    saved: dict[str, types.ModuleType | None] = {}

    cc = types.ModuleType("custom_components")
    cc.__path__ = [str(COMPONENT_DIR.parent)]
    pkg = types.ModuleType(PKG_NAME)
    pkg.__path__ = [str(COMPONENT_DIR)]
    const_mod = types.ModuleType(f"{PKG_NAME}.const")
    const_mod.DOMAIN = "snmp_switch_manager"

    class _StaticPathConfig:
        def __init__(self, url_path: str, path: str, cache_headers: bool = True) -> None:
            self.url_path = url_path
            self.path = path
            self.cache_headers = cache_headers

    ha = types.ModuleType("homeassistant")
    ha_core = types.ModuleType("homeassistant.core")
    ha_core.HomeAssistant = object
    ha_components = types.ModuleType("homeassistant.components")
    ha_http = types.ModuleType("homeassistant.components.http")
    ha_http.StaticPathConfig = _StaticPathConfig
    ha_frontend = types.ModuleType("homeassistant.components.frontend")
    add_extra_js_url = MagicMock()
    ha_frontend.add_extra_js_url = add_extra_js_url
    ha_loader = types.ModuleType("homeassistant.loader")
    ha_loader.async_get_integration = get_integration

    overrides = {
        "custom_components": cc,
        PKG_NAME: pkg,
        f"{PKG_NAME}.const": const_mod,
        "homeassistant": ha,
        "homeassistant.core": ha_core,
        "homeassistant.components": ha_components,
        "homeassistant.components.http": ha_http,
        "homeassistant.components.frontend": ha_frontend,
        "homeassistant.loader": ha_loader,
    }
    for name, mod in overrides.items():
        saved[name] = sys.modules.get(name)
        sys.modules[name] = mod

    try:
        spec = importlib.util.spec_from_file_location(
            f"{PKG_NAME}.frontend_test", COMPONENT_DIR / "frontend.py"
        )
        assert spec and spec.loader
        frontend_mod = importlib.util.module_from_spec(spec)
        frontend_mod.__package__ = PKG_NAME
        sys.modules[spec.name] = frontend_mod
        spec.loader.exec_module(frontend_mod)

        hass = MagicMock()
        hass.async_add_executor_job = AsyncMock(side_effect=lambda fn, *a: fn(*a))
        hass.http = MagicMock()
        hass.http.async_register_static_paths = AsyncMock()
        hass.data = {}

        asyncio.run(frontend_mod.async_register_frontend(hass))
        return hass, add_extra_js_url, hass.http.async_register_static_paths
    finally:
        sys.modules.pop(f"{PKG_NAME}.frontend_test", None)
        for name, mod in saved.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod


def test_async_register_frontend_uses_add_extra_js_url() -> None:
    """Verify async_register_frontend registers static path and calls add_extra_js_url."""
    fake_integration = types.SimpleNamespace(version="0.6.22")
    hass, add_extra_js_url, register_static = _run_register_frontend(
        AsyncMock(return_value=fake_integration)
    )

    register_static.assert_awaited_once()
    static_configs = register_static.await_args.args[0]
    assert len(static_configs) == 1
    assert (
        static_configs[0].url_path
        == "/snmp-switch-manager-frontend/snmp-switch-manager-card.js"
    )
    assert static_configs[0].cache_headers is False

    add_extra_js_url.assert_called_once_with(
        hass,
        "/snmp-switch-manager-frontend/snmp-switch-manager-card.js?v=0.6.22",
    )


def test_async_register_frontend_falls_back_to_manifest_version() -> None:
    """Verify async_register_frontend falls back to manifest.json via executor."""
    manifest_version = json.loads(
        (COMPONENT_DIR / "manifest.json").read_text(encoding="utf-8")
    )["version"]
    hass, add_extra_js_url, _ = _run_register_frontend(
        AsyncMock(side_effect=RuntimeError("loader unavailable"))
    )

    assert hass.async_add_executor_job.await_count == 2
    add_extra_js_url.assert_called_once_with(
        hass,
        f"/snmp-switch-manager-frontend/snmp-switch-manager-card.js?v={manifest_version}",
    )
