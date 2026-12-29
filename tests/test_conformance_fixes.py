"""Tests verifying HACS conformance fixes (shared session, reauth, non-blocking DB cache)."""

from __future__ import annotations

import asyncio
import importlib.util
from pathlib import Path
import sys
import types
from unittest.mock import AsyncMock, MagicMock

COMPONENT_DIR = (
    Path(__file__).resolve().parents[1] / "custom_components" / "snmp_switch_manager"
)
PKG_NAME = "custom_components.snmp_switch_manager"


def _install_stub_modules(saved: dict[str, types.ModuleType | None], overrides: dict[str, types.ModuleType]) -> None:
    for name, mod in overrides.items():
        if name not in saved:
            saved[name] = sys.modules.get(name)
        sys.modules[name] = mod


def _restore_modules(saved: dict[str, types.ModuleType | None]) -> None:
    for name, mod in saved.items():
        if mod is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = mod


def _load_module_file(mod_name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(mod_name, file_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    return module


def test_github_uses_shared_clientsession() -> None:
    """Verify github.py uses HA's async_get_clientsession(hass) and never creates ClientSession."""
    source = (COMPONENT_DIR / "github.py").read_text(encoding="utf-8")
    assert "aiohttp.ClientSession" not in source
    assert "async_get_clientsession(hass)" in source

    saved: dict[str, types.ModuleType | None] = {}
    mock_response = MagicMock()
    mock_response.status = 200
    mock_response.json = AsyncMock(return_value={"device_code": "dc", "user_code": "uc"})
    mock_response.__aenter__ = AsyncMock(return_value=mock_response)
    mock_response.__aexit__ = AsyncMock(return_value=False)

    mock_session = MagicMock()
    mock_session.post = MagicMock(return_value=mock_response)
    mock_get_session = MagicMock(return_value=mock_session)

    cc = types.ModuleType("custom_components")
    cc.__path__ = [str(COMPONENT_DIR.parent)]
    pkg = types.ModuleType(PKG_NAME)
    pkg.__path__ = [str(COMPONENT_DIR)]
    const_mod = types.ModuleType(f"{PKG_NAME}.const")
    const_mod.GITHUB_BRANCH = "main"

    ha = types.ModuleType("homeassistant")
    ha_core = types.ModuleType("homeassistant.core")
    ha_core.HomeAssistant = object
    ha_helpers = types.ModuleType("homeassistant.helpers")
    ha_aiohttp = types.ModuleType("homeassistant.helpers.aiohttp_client")
    ha_aiohttp.async_get_clientsession = mock_get_session

    _install_stub_modules(
        saved,
        {
            "custom_components": cc,
            PKG_NAME: pkg,
            f"{PKG_NAME}.const": const_mod,
            "homeassistant": ha,
            "homeassistant.core": ha_core,
            "homeassistant.helpers": ha_helpers,
            "homeassistant.helpers.aiohttp_client": ha_aiohttp,
        },
    )
    try:
        gh_mod = _load_module_file(f"{PKG_NAME}.github_test", COMPONENT_DIR / "github.py")
        fake_hass = object()
        result = asyncio.run(gh_mod.request_device_code(fake_hass, "client-123"))
        assert result == {"device_code": "dc", "user_code": "uc"}
        mock_get_session.assert_called_once_with(fake_hass)
        mock_session.post.assert_called_once()
    finally:
        sys.modules.pop(f"{PKG_NAME}.github_test", None)
        _restore_modules(saved)


def test_options_flow_database_is_non_blocking() -> None:
    """Verify _get_database() never loads from disk and _async_get_database() uses executor."""
    saved: dict[str, types.ModuleType | None] = {}

    class _DummyVol:
        Schema = staticmethod(lambda x: x)
        Optional = staticmethod(lambda k, default=None: k)
        Required = staticmethod(lambda k, default=None: k)

    vol_mod = types.ModuleType("voluptuous")
    vol_mod.Schema = _DummyVol.Schema
    vol_mod.Optional = _DummyVol.Optional
    vol_mod.Required = _DummyVol.Required

    class _OptionsFlow:
        def __init__(self, *args, **kwargs) -> None:
            pass

        def async_show_form(self, **kwargs):
            return {"type": "form", **kwargs}

        def async_show_menu(self, **kwargs):
            return {"type": "menu", **kwargs}

    ha = types.ModuleType("homeassistant")
    ha_ce = types.ModuleType("homeassistant.config_entries")
    ha_ce.ConfigEntry = object
    ha_ce.ConfigFlowResult = dict
    ha_ce.OptionsFlow = _OptionsFlow
    ha_helpers = types.ModuleType("homeassistant.helpers")
    ha_cv = types.ModuleType("homeassistant.helpers.config_validation")
    ha_cv.boolean = bool
    ha_selector = types.ModuleType("homeassistant.helpers.selector")
    for attr in ("SelectSelector", "SelectSelectorConfig", "SelectOptionDict", "SelectSelectorMode"):
        setattr(ha_selector, attr, MagicMock())

    cc = types.ModuleType("custom_components")
    cc.__path__ = [str(COMPONENT_DIR.parent)]
    pkg = types.ModuleType(PKG_NAME)
    pkg.__path__ = [str(COMPONENT_DIR)]

    const_mod = types.ModuleType(f"{PKG_NAME}.const")
    for name in (
        "CONF_FEATURE_OVERRIDES",
        "CONF_OVERRIDE_COMMUNITY",
        "CONF_OVERRIDE_PORT",
        "CONF_UPTIME_POLL_INTERVAL",
        "CONF_SNMP_VERSION",
        "CONF_SNMPV3_USERNAME",
        "CONF_SNMPV3_AUTH_PROTOCOL",
        "CONF_SNMPV3_AUTH_PASSWORD",
        "CONF_SNMPV3_PRIV_PROTOCOL",
        "CONF_SNMPV3_PRIV_PASSWORD",
    ):
        setattr(const_mod, name, name.lower())
    const_mod.DEFAULT_UPTIME_POLL_INTERVAL = 60
    const_mod.MIN_UPTIME_POLL_INTERVAL = 10
    const_mod.MAX_UPTIME_POLL_INTERVAL = 3600
    const_mod.SNMP_VERSION_V1 = "1"
    const_mod.SNMP_VERSION_V2C = "2c"
    const_mod.SNMP_VERSION_V3 = "3"
    const_mod.SNMPV3_AUTH_NONE = "none"
    const_mod.SNMPV3_AUTH_SHA = "sha"
    const_mod.SNMPV3_AUTH_MD5 = "md5"
    const_mod.SNMPV3_PRIV_NONE = "none"

    load_db_mock = MagicMock(return_value={"vendors": {"vendors": [{"name": "TestVendor"}]}})
    cf_mod = types.ModuleType(f"{PKG_NAME}.config_flow")
    cf_mod.PASSWORD_SELECTOR = MagicMock()
    cf_mod.SNMPV3_PRIVACY_SELECTOR = MagicMock()
    cf_mod.load_database = load_db_mock

    of_pkg = types.ModuleType(f"{PKG_NAME}.options_flow_test")
    of_pkg.__path__ = [str(COMPONENT_DIR / "options_flow")]

    stubs: dict[str, types.ModuleType] = {
        "voluptuous": vol_mod,
        "homeassistant": ha,
        "homeassistant.config_entries": ha_ce,
        "homeassistant.helpers": ha_helpers,
        "homeassistant.helpers.config_validation": ha_cv,
        "homeassistant.helpers.selector": ha_selector,
        "custom_components": cc,
        PKG_NAME: pkg,
        f"{PKG_NAME}.const": const_mod,
        f"{PKG_NAME}.config_flow": cf_mod,
    }
    mixin_map = {
        "interfaces": "InterfacesOptionsMixin",
        "naming": "InterfacesNamingMixin",
        "icons": "InterfacesIconsMixin",
        "bandwidth": "BandwidthOptionsMixin",
        "interface_errors": "InterfaceErrorsOptionsMixin",
        "overrides_basic": "OverridesBasicMixin",
        "overrides_hardware": "OverridesHardwareMixin",
        "overrides_power": "OverridesPowerMixin",
        "overrides_env": "OverridesEnvMixin",
        "overrides_topology": "OverridesTopologyMixin",
    }
    for sub, cls_name in mixin_map.items():
        m = types.ModuleType(f"{PKG_NAME}.options_flow.{sub}")
        setattr(m, cls_name, type(cls_name, (), {}))
        stubs[f"{PKG_NAME}.options_flow.{sub}"] = m

    _install_stub_modules(saved, stubs)
    try:
        of_mod = _load_module_file(
            f"{PKG_NAME}.options_flow.__init__", COMPONENT_DIR / "options_flow" / "__init__.py"
        )
        entry = types.SimpleNamespace(options={}, data={}, entry_id="e1")
        handler = of_mod.OptionsFlowHandler(entry)
        handler.hass = types.SimpleNamespace(
            async_add_executor_job=AsyncMock(side_effect=lambda fn, *a: fn(*a))
        )

        # Synchronous getter returns {} without touching disk
        assert handler._get_database() == {}
        load_db_mock.assert_not_called()

        # Async getter loads via executor and caches
        loaded = asyncio.run(handler._async_get_database())
        assert loaded == {"vendors": {"vendors": [{"name": "TestVendor"}]}}
        handler.hass.async_add_executor_job.assert_awaited_once_with(load_db_mock)
        assert handler._get_database() == loaded

        # Second async call hits cache
        asyncio.run(handler._async_get_database())
        handler.hass.async_add_executor_job.assert_awaited_once()
    finally:
        sys.modules.pop(f"{PKG_NAME}.options_flow.__init__", None)
        _restore_modules(saved)


def test_config_flow_reauth_v2c_and_v3() -> None:
    """Verify ConfigFlow.async_step_reauth / async_step_reauth_confirm handles v2c & v3."""
    saved: dict[str, types.ModuleType | None] = {}

    class _DummyVol:
        @staticmethod
        def Schema(d):
            return d

        @staticmethod
        def Optional(k, default=None):
            return k

        @staticmethod
        def Required(k, default=None):
            return k

    vol_mod = types.ModuleType("voluptuous")
    vol_mod.Schema = _DummyVol.Schema
    vol_mod.Optional = _DummyVol.Optional
    vol_mod.Required = _DummyVol.Required

    class _SnmpAuthError(Exception):
        pass

    class _SnmpConnectionError(Exception):
        pass

    class _BaseConfigFlow:
        def __init_subclass__(cls, domain=None, **kwargs):
            super().__init_subclass__(**kwargs)

        def async_show_form(self, **kwargs):
            return {"type": "form", **kwargs}

        def async_update_reload_and_abort(self, entry, data_updates=None, **kwargs):
            return {"type": "abort", "reason": "reauth_successful", "entry": entry, "data_updates": data_updates}

    ha = types.ModuleType("homeassistant")
    ha_ce = types.ModuleType("homeassistant.config_entries")
    ha_ce.ConfigFlow = _BaseConfigFlow
    ha_ce.ConfigEntry = object
    ha_ce.ConfigFlowResult = dict
    ha_ce.OptionsFlow = object
    ha_const = types.ModuleType("homeassistant.const")
    ha_const.CONF_HOST = "host"
    ha_const.CONF_PORT = "port"
    ha_helpers = types.ModuleType("homeassistant.helpers")
    ha_selector = types.ModuleType("homeassistant.helpers.selector")
    for attr in (
        "SelectSelector",
        "SelectSelectorConfig",
        "SelectOptionDict",
        "SelectSelectorMode",
        "TextSelector",
        "TextSelectorConfig",
    ):
        setattr(ha_selector, attr, MagicMock())
    ha_selector.TextSelectorType = types.SimpleNamespace(PASSWORD="password")

    cc = types.ModuleType("custom_components")
    cc.__path__ = [str(COMPONENT_DIR.parent)]
    pkg = types.ModuleType(PKG_NAME)
    pkg.__path__ = [str(COMPONENT_DIR)]

    const_mod = types.ModuleType(f"{PKG_NAME}.const")
    const_mod.DOMAIN = "snmp_switch_manager"
    const_mod.CONF_COMMUNITY = "community"
    const_mod.CONF_OVERRIDE_COMMUNITY = "override_community"
    const_mod.DEFAULT_PORT = 161
    const_mod.CONF_SNMP_VERSION = "snmp_version"
    const_mod.SNMP_VERSION_V1 = "1"
    const_mod.SNMP_VERSION_V2C = "2c"
    const_mod.SNMP_VERSION_V3 = "3"
    const_mod.CONF_SNMPV3_USERNAME = "snmpv3_username"
    const_mod.CONF_SNMPV3_AUTH_PROTOCOL = "snmpv3_auth_protocol"
    const_mod.CONF_SNMPV3_AUTH_PASSWORD = "snmpv3_auth_password"
    const_mod.CONF_SNMPV3_PRIV_PROTOCOL = "snmpv3_priv_protocol"
    const_mod.CONF_SNMPV3_PRIV_PASSWORD = "snmpv3_priv_password"
    const_mod.SNMPV3_AUTH_NONE = "none"
    const_mod.SNMPV3_AUTH_SHA = "sha"
    const_mod.SNMPV3_AUTH_MD5 = "md5"
    const_mod.SNMPV3_PRIV_NONE = "none"
    const_mod.SNMPV3_PRIV_DES = "des"
    const_mod.SNMPV3_PRIV_AES = "aes"
    const_mod.CONF_LEGACY_DEVICE_ID = "legacy_device_id"

    test_conn_mock = AsyncMock(return_value=True)
    helpers_mod = types.ModuleType(f"{PKG_NAME}.helpers")
    helpers_mod.test_connection = test_conn_mock
    helpers_mod.get_sysname = AsyncMock(return_value="sw1")
    helpers_mod.get_snmp_connection_settings = lambda data, opts: {
        "host": data.get("host", ""),
        "port": data.get("port", 161),
        "version": (opts or {}).get("snmp_version") or data.get("snmp_version", "2c"),
        "community": (opts or {}).get("override_community") or data.get("community", ""),
        "snmpv3_username": (opts or {}).get("snmpv3_username") or data.get("snmpv3_username", ""),
        "snmpv3_auth_protocol": (opts or {}).get("snmpv3_auth_protocol") or data.get("snmpv3_auth_protocol", "sha"),
        "snmpv3_priv_protocol": (opts or {}).get("snmpv3_priv_protocol") or data.get("snmpv3_priv_protocol", "none"),
    }

    compat_mod = types.ModuleType(f"{PKG_NAME}.snmp_compat")
    compat_mod.SnmpAuthError = _SnmpAuthError
    compat_mod.SnmpConnectionError = _SnmpConnectionError

    _install_stub_modules(
        saved,
        {
            "voluptuous": vol_mod,
            "homeassistant": ha,
            "homeassistant.config_entries": ha_ce,
            "homeassistant.const": ha_const,
            "homeassistant.helpers": ha_helpers,
            "homeassistant.helpers.selector": ha_selector,
            "custom_components": cc,
            PKG_NAME: pkg,
            f"{PKG_NAME}.const": const_mod,
            f"{PKG_NAME}.helpers": helpers_mod,
            f"{PKG_NAME}.snmp_compat": compat_mod,
        },
    )
    try:
        cf_mod = _load_module_file(f"{PKG_NAME}.config_flow_test", COMPONENT_DIR / "config_flow.py")
        flow = cf_mod.ConfigFlow()
        updated_entries: list[dict] = []
        flow.hass = types.SimpleNamespace(
            config_entries=types.SimpleNamespace(
                async_update_entry=lambda entry, options=None: updated_entries.append(options)
            )
        )

        # v2c auth error path
        v2_entry = types.SimpleNamespace(
            data={"host": "10.0.0.1", "port": 161, "snmp_version": "2c", "community": "old"},
            options={"override_community": "stale"},
        )
        flow._get_reauth_entry = lambda: v2_entry
        res = asyncio.run(flow.async_step_reauth(v2_entry.data))
        assert res["type"] == "form" and res["step_id"] == "reauth_confirm"

        test_conn_mock.side_effect = _SnmpAuthError("bad")
        res = asyncio.run(flow.async_step_reauth_confirm({"community": "wrong"}))
        assert res["type"] == "form" and res["errors"]["base"] == "invalid_auth"

        # v2c success clears stale override_community and aborts
        test_conn_mock.side_effect = None
        test_conn_mock.return_value = True
        res = asyncio.run(flow.async_step_reauth_confirm({"community": "newcomm"}))
        assert res["type"] == "abort" and res["data_updates"] == {"community": "newcomm"}
        assert updated_entries == [{}]

        # v3 short password validation + success
        v3_entry = types.SimpleNamespace(
            data={"host": "10.0.0.2", "port": 161, "snmp_version": "3", "snmpv3_username": "admin"},
            options={},
        )
        flow._get_reauth_entry = lambda: v3_entry
        res = asyncio.run(
            flow.async_step_reauth_confirm(
                {
                    "snmpv3_username": "admin",
                    "snmpv3_auth_protocol": "sha",
                    "snmpv3_auth_password": "short",
                    "snmpv3_priv_protocol": "none",
                    "snmpv3_priv_password": "",
                }
            )
        )
        assert res["type"] == "form"
        assert res["errors"]["snmpv3_auth_password"] == "invalid_password_length"

        res = asyncio.run(
            flow.async_step_reauth_confirm(
                {
                    "snmpv3_username": "admin",
                    "snmpv3_auth_protocol": "sha",
                    "snmpv3_auth_password": "validpassword123",
                    "snmpv3_priv_protocol": "none",
                    "snmpv3_priv_password": "",
                }
            )
        )
        assert res["type"] == "abort"
        assert res["data_updates"]["snmpv3_auth_password"] == "validpassword123"
    finally:
        sys.modules.pop(f"{PKG_NAME}.config_flow_test", None)
        _restore_modules(saved)
