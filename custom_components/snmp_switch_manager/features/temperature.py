"""Temperature polling."""
from __future__ import annotations
import logging
from typing import TYPE_CHECKING, Optional, Any

if TYPE_CHECKING:
    from ..snmp import SwitchSnmpClient

from ..helpers import _parse_numeric, decode_label
from ..snmp_compat import SnmpAuthError, SnmpConnectionError

_LOGGER = logging.getLogger(__name__)


def _parse_temperature(
    val: Any,
    scale: float,
    invalid_values: set[int],
    min_temp: float = -20.0,
    max_temp: float = 100.0,
) -> Optional[int]:
    """Parse, filter invalid values, scale, and range-check a temperature reading."""
    n = _parse_numeric(val)
    if n is None or n in invalid_values:
        return None
    temp_c = float(n) * scale
    if not (min_temp <= temp_c <= max_temp):
        return None
    return int(round(temp_c))


async def poll_temperature(client: "SwitchSnmpClient", vendor: str) -> None:
    """Poll temperature metrics."""
    temp_items = client._get_database_oids("temperature", vendor)
    try:
        temps_c: dict[int, int] = {}
        unit_temp_c: Optional[int] = None
        unit_temp_state: Optional[int] = None

        for item in temp_items:
            oid = item.get("oid")
            scale = float(item.get("scale", 1.0))
            invalid_raw = item.get("invalid_values", [])
            invalid_values = {
                p for iv in invalid_raw if (p := _parse_numeric(iv)) is not None
            }
            min_temp = float(item.get("min_temp", -20.0))
            max_temp = float(item.get("max_temp", 100.0))

            if item.get("method") == "walk" and oid:
                try:
                    temp_rows = await client._async_walk(oid)
                except SnmpConnectionError as err:
                    _LOGGER.debug("Optional temperature OID walk (%s) failed: %s", oid, err)
                    temp_rows = []
                for o, val in temp_rows:
                    try:
                        idx = int(str(o).split(".")[-1])
                    except Exception:
                        continue
                    t = _parse_temperature(val, scale, invalid_values, min_temp, max_temp)
                    if t is not None:
                        temps_c[idx] = t

                if "oid_label" in item:
                    temp_labels: dict[int, str] = {}
                    try:
                        label_rows = await client._async_walk(item["oid_label"])
                    except SnmpConnectionError as err:
                        _LOGGER.debug(
                            "Optional temperature label walk (%s) failed: %s",
                            item["oid_label"],
                            err,
                        )
                        label_rows = []
                    for lo, lval in label_rows:
                        try:
                            lidx = int(str(lo).split(".")[-1])
                        except Exception:
                            continue
                        s = decode_label(lval).strip()
                        if s:
                            temp_labels[lidx] = s
                    if temp_labels:
                        client.cache.setdefault("env_temp_labels", {}).update(temp_labels)

            elif item.get("method") == "get":
                if oid:
                    try:
                        raw = await client._async_get_one(oid)
                    except SnmpConnectionError as err:
                        _LOGGER.debug("Optional temperature OID get (%s) failed: %s", oid, err)
                        raw = None
                    parsed_temp = _parse_temperature(raw, scale, invalid_values, min_temp, max_temp)
                    if parsed_temp is not None:
                        unit_temp_c = parsed_temp
                if "oid_state" in item:
                    try:
                        raw_s = await client._async_get_one(item["oid_state"])
                    except SnmpConnectionError as err:
                        _LOGGER.debug(
                            "Optional temperature state OID get (%s) failed: %s",
                            item["oid_state"],
                            err,
                        )
                        raw_s = None
                    n = _parse_numeric(raw_s)
                    if n is not None:
                        unit_temp_state = int(n)

        client.cache["env_temps_c"] = temps_c or None
        client.cache["env_unit_temp_c"] = unit_temp_c
        client.cache["env_unit_temp_state"] = unit_temp_state

    except SnmpAuthError:
        raise
    except Exception:
        client.cache["env_temps_c"] = None
        client.cache["env_unit_temp_c"] = None
        client.cache["env_unit_temp_state"] = None
