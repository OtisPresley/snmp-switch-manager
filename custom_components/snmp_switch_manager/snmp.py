from __future__ import annotations

import contextlib
import time
import logging
import os
import json
from typing import Any, Dict, Optional, List

from homeassistant.core import HomeAssistant

from .features.cpu import poll_cpu
from .features.memory import poll_memory
from .features.interfaces import poll_interfaces
from .features.ipv4 import poll_ipv4
from .features.power import poll_power
from .features.fans import poll_fans
from .features.psu import poll_psu
from .features.temperature import poll_temperature
from .features.entity_sensor import poll_entity_sensor_fallback
from .features.bandwidth import poll_bandwidth
from .features.interface_errors import poll_interface_errors
from .features.poe import poll_poe
from .features.h3c import poll_h3c_environment
from .features.engine import ensure_engine
from .features.device_info import initialize_device_info, refresh_device_info
from .features.auth import build_auth_data

from .snmp_compat import (
    AdaptiveSnmpTimeout,
    SnmpAuthError,
    SnmpConnectionError,
    UdpTransportTarget,
    ContextData,
    _do_get_one,
    _do_get_many,
    _do_next_walk,
    _do_bulk_walk,
    _do_set_alias,
    _do_set_admin_status,
    _do_set_poe_admin,
    _do_set_poe_priority,
    _do_set_system_string,
)


# Canonical OIDs from const.py (original repo)
from .const import (
    OID_sysDescr,
    OID_sysName,
    OID_sysUpTime,
    OID_sysContact,
    OID_sysLocation,
    CONF_BW_INCLUDE_STARTS_WITH,
    CONF_BW_INCLUDE_CONTAINS,
    CONF_BW_INCLUDE_ENDS_WITH,
    CONF_BW_EXCLUDE_STARTS_WITH,
    CONF_BW_EXCLUDE_CONTAINS,
    CONF_BW_EXCLUDE_ENDS_WITH,
    CONF_IF_ERRORS_INCLUDE_STARTS_WITH,
    CONF_IF_ERRORS_INCLUDE_CONTAINS,
    CONF_IF_ERRORS_INCLUDE_ENDS_WITH,
    CONF_IF_ERRORS_EXCLUDE_STARTS_WITH,
    CONF_IF_ERRORS_EXCLUDE_CONTAINS,
    CONF_IF_ERRORS_EXCLUDE_ENDS_WITH,
    CONF_ENV_ENABLE,
    CONF_ENV_MODE,
    CONF_ENV_POLL_INTERVAL,
    ENV_MODE_ATTRIBUTES,
    DEFAULT_ENV_POLL_INTERVAL,
)

_LOGGER = logging.getLogger(__name__)

# ---------- client ----------

class SwitchSnmpClient:
    """SNMP client using PySNMP v7 asyncio API."""

    def __init__(
        self,
        hass: HomeAssistant,
        host: str,
        snmp_settings: Dict[str, Any],
        custom_oids: Optional[Dict[str, str]] = None,
        bandwidth_options: Optional[Dict[str, Any]] = None,
        interface_error_options: Optional[Dict[str, Any]] = None,
        poe_options: Optional[Dict[str, Any]] = None,
        env_options: Optional[Dict[str, Any]] = None,
        feature_overrides: Optional[Dict[str, Any]] = None,
        adaptive_timeout: Optional[AdaptiveSnmpTimeout] = None,
    ) -> None:
        self.hass = hass
        self.host = host
        self._snmp_settings = dict(snmp_settings or {})
        self.port = int(self._snmp_settings.get("port") or 161)
        self.custom_oids: Dict[str, str] = dict(custom_oids or {})
        self.feature_overrides: Dict[str, Any] = dict(feature_overrides or {})
        self._database: Dict[str, Any] = {}

        # Bandwidth sensor options (set by config entry options)
        self._bandwidth_options: Dict[str, Any] = dict(bandwidth_options or {})
        
        def _clean_list(key: str) -> tuple[str, ...]:
            return tuple(str(s).strip().lower() for s in (self._bandwidth_options.get(key, []) or []) if str(s).strip())

        self._bw_include_starts = _clean_list(CONF_BW_INCLUDE_STARTS_WITH)
        self._bw_include_contains = _clean_list(CONF_BW_INCLUDE_CONTAINS)
        self._bw_include_ends = _clean_list(CONF_BW_INCLUDE_ENDS_WITH)
        self._bw_exclude_starts = _clean_list(CONF_BW_EXCLUDE_STARTS_WITH)
        self._bw_exclude_contains = _clean_list(CONF_BW_EXCLUDE_CONTAINS)
        self._bw_exclude_ends = _clean_list(CONF_BW_EXCLUDE_ENDS_WITH)

        self._if_errors_options: Dict[str, Any] = dict(interface_error_options or {})

        def _clean_err_list(key: str) -> tuple[str, ...]:
            return tuple(str(s).strip().lower() for s in (self._if_errors_options.get(key, []) or []) if str(s).strip())

        self._if_errors_include_starts = _clean_err_list(CONF_IF_ERRORS_INCLUDE_STARTS_WITH)
        self._if_errors_include_contains = _clean_err_list(CONF_IF_ERRORS_INCLUDE_CONTAINS)
        self._if_errors_include_ends = _clean_err_list(CONF_IF_ERRORS_INCLUDE_ENDS_WITH)
        self._if_errors_exclude_starts = _clean_err_list(CONF_IF_ERRORS_EXCLUDE_STARTS_WITH)
        self._if_errors_exclude_contains = _clean_err_list(CONF_IF_ERRORS_EXCLUDE_CONTAINS)
        self._if_errors_exclude_ends = _clean_err_list(CONF_IF_ERRORS_EXCLUDE_ENDS_WITH)
        self._if_errors_last_poll = None
        self._if_errors_last: Dict[int, Dict[str, Any]] = {}

        self._poe_options = poe_options or {}
        self._poe_last_poll: float = 0.0

        self._env_options = env_options or {}
        self._env_last_poll: float = 0.0
        self._bw_last_poll = None  # monotonic timestamp of last bandwidth counter poll
        self._bw_use_hc: Optional[bool] = None
        self._ifhighspeed_unsupported: bool = False
        self._bw_last: Dict[int, Dict[str, Any]] = {}

        self.engine = None
        self.target = None
        self.adaptive_timeout = (
            adaptive_timeout if adaptive_timeout is not None else AdaptiveSnmpTimeout()
        )
        self._optional_depth: int = 0
        self._target_args = ((host, self.port),)
        self._target_kwargs = dict(
            timeout=self.adaptive_timeout.timeout,
            retries=self.adaptive_timeout.retries,
        )

        # SNMP auth/security model (v2c community or v3 USM)
        self.auth_data = self._build_auth_data(self._snmp_settings)
        self.context = ContextData()

        self.cache: Dict[str, Any] = {
            "sysDescr": None,
            "sysName": None,
            "sysUpTime": None,
            "ifTable": {},
            "ipIndex": {},
            "ipMask": {},
            "manufacturer": None,
            "model": None,
            "firmware": None,
        }

        # sysUpTime updates continuously; to avoid excessive churn in Home
        # Assistant, we throttle polling separately from the main coordinator.
        # These are used by async_poll().
        self._last_uptime_poll: float = 0.0
        self._uptime_poll_interval: float = 300.0

        # IPv4 address data rarely changes; throttle refreshes independently.
        self._last_ipv4_poll: float = 0.0
        self._ipv4_poll_interval: float = 300.0

        # Vendor-specific firmware/model OIDs (CBS350, Zyxel, MikroTik) never
        # change at runtime; fetch once during async_initialize and skip on polls.
        self._vendor_oids_fetched: bool = False

    def _load_database(self) -> None:
        """Load OID database from JSON files."""
        self._database = {}
        db_path = os.path.join(os.path.dirname(__file__), "database")
        if not os.path.exists(db_path):
            _LOGGER.warning("Database directory not found: %s", db_path)
            return
        
        for filename in os.listdir(db_path):
            if filename.endswith(".json"):
                key = filename[:-5]
                try:
                    with open(os.path.join(db_path, filename), "r") as f:
                        self._database[key] = json.load(f)
                except Exception as e:
                    _LOGGER.error("Failed to load database file %s: %s", filename, e)

    def _get_vendor_info(self) -> Dict[str, Any]:
        """Determine vendor metadata dynamically based on sysObjectID or sysDescr."""
        sys_obj_id = self.cache.get("sysObjectID") or ""
        sys_descr = self.cache.get("sysDescr") or ""
        vendors_db = self._database.get("vendors", {}).get("vendors", [])

        # 1. Match by sysObjectID prefix first
        for v in vendors_db:
            prefix = v.get("sys_object_id_prefix")
            if prefix and sys_obj_id.startswith(prefix):
                return v

        # 2. Match by keywords in sysDescr or sysObjectID
        for v in vendors_db:
            keywords = v.get("keywords", [])
            for kw in keywords:
                if kw and (kw.lower() in sys_descr.lower() or kw.lower() in sys_obj_id.lower()):
                    return v

        # 3. Match by name in sysDescr
        for v in vendors_db:
            name = v.get("name")
            if name and name.lower() in sys_descr.lower():
                return v

        # Fallback to standard
        for v in vendors_db:
            if v.get("name") == "Standard":
                return v

        return {"name": "Unknown"}

    def _get_vendor(self) -> str:
        """Determine vendor based on sysObjectID from database."""
        return self._get_vendor_info().get("name", "Unknown")

    def _get_database_oids(self, feature: str, vendor: str) -> List[Dict[str, Any]]:
        """Get OIDs for a specific feature and vendor from database."""
        # Check for feature overrides
        if feature in self.feature_overrides:
            override = self.feature_overrides[feature]
            # Ensure vendors list is present for compatibility
            if "vendors" not in override:
                override["vendors"] = [vendor]
            return [override]
            
        db = self._database.get(feature, {}).get(feature, [])
        vendor_lower = vendor.lower()
        return [item for item in db if any(v.lower() == vendor_lower for v in item.get("vendors", []))]

    def _custom_oid(self, key: str) -> Optional[str]:
        val = (self.custom_oids or {}).get(key)
        if not val:
            return None
        v = str(val).strip()
        if not v:
            return None
        if v.startswith("."):
            v = v[1:]
        return v

    @staticmethod
    def _build_auth_data(settings: Dict[str, Any]):
        """Build pysnmp authData object — delegates to features/auth.py."""
        return build_auth_data(settings)


    def set_uptime_poll_interval(self, seconds: float | int) -> None:
        """Set the sysUpTime throttling interval (seconds)."""
        try:
            val = float(seconds)
        except Exception:
            val = 300.0
        # Guard against non-positive or NaN values
        if not (val > 0):
            val = 300.0
        self._uptime_poll_interval = val

    async def _ensure_engine(self) -> None:
        await ensure_engine(self)

    @contextlib.contextmanager
    def optional_snmp(self):
        """Mark nested SNMP calls as optional so timeouts do not inflate adaptive timeout."""
        self._optional_depth += 1
        try:
            yield
        finally:
            self._optional_depth -= 1

    async def _ensure_target(self) -> None:
        if self.target is None:
            self._target_kwargs = dict(
                timeout=self.adaptive_timeout.timeout,
                retries=self.adaptive_timeout.retries,
            )
            self.target = await UdpTransportTarget.create(*self._target_args, **self._target_kwargs)
        self.adaptive_timeout.apply(self.target)

    # ---------- lifecycle / fetch ----------

    async def async_close(self) -> None:
        """Release pysnmp resources (transport handles, background tasks).

        Must be called from async_unload_entry to prevent resource leaks on
        integration reload or reconfiguration.
        """
        if self.engine is None:
            return
        try:
            # pysnmp 7.x (v3arch asyncio): close the transport dispatcher.
            dispatcher = getattr(self.engine, "transport_dispatcher", None) or getattr(
                self.engine, "transportDispatcher", None
            )
            if dispatcher is not None:
                close_fn = getattr(dispatcher, "close_dispatcher", None) or getattr(
                    dispatcher, "closeDispatcher", None
                )
                if callable(close_fn):
                    close_fn()
        except Exception:
            pass
        finally:
            self.engine = None
            self.target = None

    async def async_initialize(self, *, retry_on_timeout: bool = False) -> None:
        await self.hass.async_add_executor_job(self._load_database)
        await self._ensure_engine()
        await self._ensure_target()

        # Issue a warm-up GET to flush any remaining lazy pysnmp internal state and verify auth/connection.
        # This will propagate any SnmpAuthError directly to notify Home Assistant on invalid credentials.
        try:
            await self._async_get_one(OID_sysDescr)
        except SnmpConnectionError:
            if not retry_on_timeout:
                raise
            _LOGGER.debug(
                "Initial SNMP GET for %s timed out; retrying once with adaptive timeout=%.2fs retries=%d",
                self.host,
                self.adaptive_timeout.timeout,
                self.adaptive_timeout.retries,
            )
            await self._async_get_one(OID_sysDescr)

    async def _async_get_one(self, oid: str) -> Optional[str]:
        await self._ensure_engine()
        await self._ensure_target()
        t0 = time.monotonic()
        try:
            res = await _do_get_one(self.engine, self.auth_data, self.target, self.context, oid)
        except SnmpConnectionError:
            if self._optional_depth == 0:
                self.adaptive_timeout.record_timeout(self.target, self.host)
            raise
        if self._optional_depth == 0:
            self.adaptive_timeout.record_success(time.monotonic() - t0, self.target, self.host)
        return res

    async def _async_walk(self, base_oid: str) -> list[tuple[str, Any]]:
        await self._ensure_engine()
        await self._ensure_target()
        try:
            res = await _do_next_walk(self.engine, self.auth_data, self.target, self.context, base_oid)
        except SnmpConnectionError:
            if self._optional_depth == 0:
                self.adaptive_timeout.record_timeout(self.target, self.host)
            raise
        if self._optional_depth == 0:
            self.adaptive_timeout.record_success(None, self.target, self.host)
        return res

    async def _async_walk_many(self, *base_oids: str) -> list[list[tuple[str, Any]]]:
        """Walk several columns of one table together, one GETBULK stream for all.

        Returns one result list per base, in argument order - a drop-in for
        ``asyncio.gather(self._async_walk(a), self._async_walk(b), ...)``,
        which ran a separate stream per column.
        """
        await self._ensure_engine()
        await self._ensure_target()
        try:
            got = await _do_bulk_walk(self.engine, self.auth_data, self.target, self.context, list(base_oids))
        except SnmpConnectionError:
            if self._optional_depth == 0:
                self.adaptive_timeout.record_timeout(self.target, self.host)
            raise
        if self._optional_depth == 0:
            self.adaptive_timeout.record_success(None, self.target, self.host)
        return [got[b] for b in base_oids]




    async def async_refresh_all(self) -> None:
        await self._ensure_engine()
        await self._ensure_target()
        await poll_interfaces(self, dynamic_only=False)
        with self.optional_snmp():
            await poll_ipv4(self)

    async def async_refresh_dynamic(self) -> None:
        await self._ensure_engine()
        await self._ensure_target()
        if not self.cache.get("ifTable"):
            await poll_interfaces(self, dynamic_only=False)
        else:
            await poll_interfaces(self, dynamic_only=True)
        # IPv4 data rarely changes; throttle separately (default 300 s).
        now_mono = time.monotonic()
        if (
            self._last_ipv4_poll == 0.0
            or (now_mono - self._last_ipv4_poll) >= self._ipv4_poll_interval
        ):
            self._last_ipv4_poll = now_mono
            with self.optional_snmp():
                await poll_ipv4(self)

    # ---------- coordinator hook ----------
    async def async_poll(self) -> Dict[str, Any]:
        # Keep system/diagnostic fields fresh (e.g., sysUpTime) so diagnostic
        # sensors update without requiring an integration restart.
        await self._ensure_engine()
        await self._ensure_target()

        # sysUpTime can be very "chatty"; poll it less frequently.
        now_mono = time.monotonic()
        poll_uptime = (
            "sysUpTime" not in self.cache
            or (now_mono - self._last_uptime_poll) >= float(self._uptime_poll_interval)
        )

        if poll_uptime:
            self._last_uptime_poll = now_mono

        sysname_oid = self._custom_oid("name") or self._custom_oid("hostname") or OID_sysName
        uptime_oid = self._custom_oid("uptime") or OID_sysUpTime
        syscontact_oid = self._custom_oid("contact") or OID_sysContact
        syslocation_oid = self._custom_oid("location") or OID_sysLocation

        # Description, name, contact and location change when someone edits
        # them, not every ten seconds. They were re-read on every poll; now
        # they ride along with uptime (default every 5 min), in ONE request
        # rather than five. Edits made through this integration update the
        # cache directly (set_system_string), so they still show at once.
        static_known = all(k in self.cache for k in ("sysDescr", "sysName", "sysContact", "sysLocation"))
        sysdescr = sysname = sysuptime = syscontact = syslocation = None
        if poll_uptime or not static_known:
            t0 = time.monotonic()
            try:
                got = await _do_get_many(
                    self.engine, self.auth_data, self.target, self.context,
                    [OID_sysDescr, sysname_oid, uptime_oid, syscontact_oid, syslocation_oid],
                )
            except SnmpConnectionError:
                self.adaptive_timeout.record_timeout(self.target, self.host)
                raise
            self.adaptive_timeout.record_success(time.monotonic() - t0, self.target, self.host)
            sysdescr, sysname, sysuptime = got.get(OID_sysDescr), got.get(sysname_oid), got.get(uptime_oid)
            syscontact, syslocation = got.get(syscontact_oid), got.get(syslocation_oid)
        if (not poll_uptime) and ("sysUpTime" in self.cache):
            sysuptime = self.cache.get("sysUpTime")
        if sysdescr is not None:
            self.cache["sysDescr"] = sysdescr
        if sysname is not None:
            self.cache["sysName"] = sysname
        if sysuptime is not None:
            self.cache["sysUpTime"] = sysuptime
        if syscontact is not None:
            self.cache["sysContact"] = syscontact
        if syslocation is not None:
            self.cache["sysLocation"] = syslocation

        # Populate manufacturer, firmware, model, and vendor flags dynamically on first poll
        if not self.cache.get("manufacturer"):
            await initialize_device_info(self)
        else:
            # Re-evaluate manufacturer/firmware from sysDescr on each subsequent poll
            await refresh_device_info(self)

        await self.async_refresh_dynamic()

        # Bandwidth counters (optional; per-device)
        with self.optional_snmp():
            await poll_bandwidth(self)

        # Interface error & discard counters (optional; per-device)
        with self.optional_snmp():
            await poll_interface_errors(self)

        # PoE (optional)
        try:
            with self.optional_snmp():
                await poll_poe(self)
        except SnmpAuthError:
            raise
        except Exception as e:
            _LOGGER.debug("PoE polling failed: %s", e)


        # Environmental power (Dell N-Series via private MIB)
        env_enabled = bool(self._env_options.get(CONF_ENV_ENABLE, False))
        env_mode = self._env_options.get(CONF_ENV_MODE, ENV_MODE_ATTRIBUTES)
        self.cache["env_enabled"] = env_enabled
        self.cache["env_mode"] = env_mode
        self.cache.setdefault("env_power_mw", {})
        self.cache.setdefault("env_power_mw_total", 0.0)

        if not env_enabled:
            # Keep keys stable, but clear values when disabled
            self.cache["env_power_mw"] = {}
            self.cache["env_power_mw_total"] = 0.0
        else:
            try:
                interval = int(self._env_options.get(CONF_ENV_POLL_INTERVAL, DEFAULT_ENV_POLL_INTERVAL))
            except Exception:
                interval = DEFAULT_ENV_POLL_INTERVAL

            should_poll = (now_mono - float(self._env_last_poll or 0.0)) >= interval
            # Always poll once on startup so we have initial values.
            should_poll = should_poll or float(self._env_last_poll or 0.0) == 0.0

            if should_poll:
                self._env_last_poll = now_mono
                with self.optional_snmp():
                    if self._get_vendor_info().get("environment_driver") == "h3c":
                        try:
                            await poll_h3c_environment(self)
                        except SnmpAuthError:
                            raise
                        except Exception as e:
                            _LOGGER.debug("H3C environmental polling failed: %s", e)
                    else:
                        vendor = self.cache.get("vendor", "Unknown")
                        for label, fn in (
                            ("memory", lambda: poll_memory(self, vendor)),
                            ("cpu", lambda: poll_cpu(self, vendor)),
                            ("power", lambda: poll_power(self, vendor)),
                            ("fans", lambda: poll_fans(self, vendor)),
                            ("psu", lambda: poll_psu(self, vendor)),
                            ("temperature", lambda: poll_temperature(self, vendor)),
                            ("entity_sensor_fallback", lambda: poll_entity_sensor_fallback(self)),
                        ):
                            try:
                                await fn()
                            except SnmpAuthError:
                                raise
                            except Exception as e:
                                _LOGGER.debug("Environmental %s polling failed: %s", label, e)





        return self.cache

    # ---------- mutations ----------
    async def set_alias(self, if_index: int, alias: str) -> bool:
        await self._ensure_engine()
        await self._ensure_target()
        ok = await _do_set_alias(self.engine, self.auth_data, self.target, self.context, if_index, alias)
        if ok:
            self.cache.setdefault("ifTable", {}).setdefault(if_index, {})["alias"] = alias
        else:
            _LOGGER.warning("Failed to set alias via SNMP on ifIndex %s", if_index)
        return ok

    async def set_admin_status(self, if_index: int, value: int) -> bool:
        await self._ensure_engine()
        await self._ensure_target()
        return await _do_set_admin_status(self.engine, self.auth_data, self.target, self.context, if_index, value)

    async def set_poe_admin(self, group_index: int, port_index: int, value: int) -> bool:
        await self._ensure_engine()
        await self._ensure_target()
        vendor = self.cache.get("vendor", "Unknown")
        poe_items = self._get_database_oids("poe", vendor)
        standard_item = None
        for item in poe_items:
            if "poe" in self.feature_overrides and item == self.feature_overrides["poe"]:
                standard_item = item
                break
            elif "oid_budget" in item:
                standard_item = item
                break
        custom_oid = (standard_item or {}).get("oid_port_admin")
        ok = await _do_set_poe_admin(self.engine, self.auth_data, self.target, self.context, group_index, port_index, value, custom_oid)
        if ok:
            # Update cache immediately
            ifindex_map = self.cache.get("ifindex_by_baseport", {})
            target_idx = ifindex_map.get(port_index, port_index)
            if target_idx in self.cache.setdefault("poe_ports", {}):
                self.cache["poe_ports"][target_idx]["admin"] = value
        else:
            _LOGGER.warning("Failed to set PoE admin via SNMP on group %s port %s", group_index, port_index)
        return ok

    async def set_poe_priority(self, group_index: int, port_index: int, value: int) -> bool:
        await self._ensure_engine()
        await self._ensure_target()
        vendor = self.cache.get("vendor", "Unknown")
        poe_items = self._get_database_oids("poe", vendor)
        standard_item = None
        for item in poe_items:
            if "poe" in self.feature_overrides and item == self.feature_overrides["poe"]:
                standard_item = item
                break
            elif "oid_budget" in item:
                standard_item = item
                break
        custom_oid = (standard_item or {}).get("oid_port_priority")
        ok = await _do_set_poe_priority(self.engine, self.auth_data, self.target, self.context, group_index, port_index, value, custom_oid)
        if ok:
            # Update cache immediately
            ifindex_map = self.cache.get("ifindex_by_baseport", {})
            target_idx = ifindex_map.get(port_index, port_index)
            if target_idx in self.cache.setdefault("poe_ports", {}):
                self.cache["poe_ports"][target_idx]["priority"] = value
        else:
            _LOGGER.warning("Failed to set PoE priority via SNMP on group %s port %s", group_index, port_index)
        return ok

    async def set_system_string(self, oid: str, value: str) -> bool:
        await self._ensure_engine()
        await self._ensure_target()
        ok = await _do_set_system_string(self.engine, self.auth_data, self.target, self.context, oid, value)
        if ok:
            if oid in (OID_sysName, self._custom_oid("name"), self._custom_oid("hostname")):
                self.cache["sysName"] = value
            elif oid in (OID_sysContact, self._custom_oid("contact")):
                self.cache["sysContact"] = value
            elif oid in (OID_sysLocation, self._custom_oid("location")):
                self.cache["sysLocation"] = value
        else:
            _LOGGER.warning("Failed to set system OID %s to value %s", oid, value)
        return ok
