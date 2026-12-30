import json
import logging
from pathlib import Path

try:
    from homeassistant.components.http import StaticPathConfig

    HAS_STATIC_PATH_CONFIG = True
except ImportError:
    HAS_STATIC_PATH_CONFIG = False

from homeassistant.core import HomeAssistant

_LOGGER = logging.getLogger(__name__)

URL_BASE = "/snmp-switch-manager-frontend"
CARD_FILENAME = "snmp-switch-manager-card.js"


def _read_manifest_version() -> str:
    """Read integration version directly from manifest.json as a fallback."""
    manifest_path = Path(__file__).parent / "manifest.json"
    with manifest_path.open("r", encoding="utf-8") as handle:
        return str(json.load(handle).get("version") or "0.0.0")


async def async_register_frontend(hass: HomeAssistant) -> None:
    """Register the frontend static path and extra JS module URL."""
    frontend_dir = Path(__file__).parent / "frontend"
    dir_exists = await hass.async_add_executor_job(frontend_dir.exists)
    if not dir_exists:
        _LOGGER.warning("Frontend directory not found at %s", frontend_dir)
        return

    if (
        hasattr(hass, "http")
        and HAS_STATIC_PATH_CONFIG
        and hasattr(hass.http, "async_register_static_paths")
    ):
        await hass.http.async_register_static_paths(
            [
                StaticPathConfig(
                    url_path=f"{URL_BASE}/{CARD_FILENAME}",
                    path=str(frontend_dir / CARD_FILENAME),
                    cache_headers=False,
                )
            ]
        )

    # Resolve the version dynamically from the integration manifest
    try:
        from homeassistant.loader import async_get_integration

        from .const import DOMAIN

        integration = await async_get_integration(hass, DOMAIN)
        version = str(integration.version)
    except Exception as err:
        _LOGGER.warning("Could not retrieve integration version via loader: %s", err)
        try:
            version = await hass.async_add_executor_job(_read_manifest_version)
        except Exception as manifest_err:
            _LOGGER.warning("Could not read version from manifest.json: %s", manifest_err)
            version = "0.0.0"

    url = f"{URL_BASE}/{CARD_FILENAME}?v={version}"

    try:
        from homeassistant.components.frontend import add_extra_js_url

        add_extra_js_url(hass, url)
        _LOGGER.info("Registered Lovelace card resource via add_extra_js_url: %s", url)
    except Exception as err:
        _LOGGER.debug("Could not register extra JS URL for %s: %s", url, err)
