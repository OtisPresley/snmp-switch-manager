"""Tests for translation file validity and placeholder parity."""

from __future__ import annotations

import json
from pathlib import Path
import re

COMPONENT_DIR = (
    Path(__file__).resolve().parents[1]
    / "custom_components"
    / "snmp_switch_manager"
)
TRANSLATIONS_DIR = COMPONENT_DIR / "translations"
PLACEHOLDER_RE = re.compile(r"\{([a-zA-Z0-9_]+)\}")


def _extract_placeholders(data: dict, prefix: str = "") -> dict[str, set[str]]:
    """Flatten a translation dict into dotted keys mapped to placeholder sets."""
    out: dict[str, set[str]] = {}
    for key, value in data.items():
        dotted = f"{prefix}.{key}" if prefix else key
        if isinstance(value, dict):
            out.update(_extract_placeholders(value, dotted))
        elif isinstance(value, str):
            out[dotted] = set(PLACEHOLDER_RE.findall(value))
    return out


def test_strings_and_en_placeholder_parity() -> None:
    """Ensure strings.json (if present) and translations/en.json have matching placeholders."""
    strings_path = COMPONENT_DIR / "strings.json"
    if not strings_path.exists():
        return
    strings_data = json.loads(strings_path.read_text(encoding="utf-8"))
    en_data = json.loads((TRANSLATIONS_DIR / "en.json").read_text(encoding="utf-8"))

    strings_ph = _extract_placeholders(strings_data)
    en_ph = _extract_placeholders(en_data)

    mismatches = [
        f"{key}: strings={strings_ph.get(key)} vs en={en_ph.get(key)}"
        for key in sorted(set(strings_ph) | set(en_ph))
        if strings_ph.get(key) != en_ph.get(key)
    ]
    assert not mismatches, "Placeholder mismatches between strings.json and en.json:\n" + "\n".join(
        mismatches
    )


def test_localized_translation_placeholder_parity() -> None:
    """Ensure every localized translation file matches en.json placeholders."""
    en_data = json.loads((TRANSLATIONS_DIR / "en.json").read_text(encoding="utf-8"))
    en_ph = _extract_placeholders(en_data)

    mismatches: list[str] = []
    for path in sorted(TRANSLATIONS_DIR.glob("*.json")):
        if path.name == "en.json":
            continue
        localized = json.loads(path.read_text(encoding="utf-8"))
        localized_ph = _extract_placeholders(localized)
        for key, expected in en_ph.items():
            if key in localized_ph and localized_ph[key] != expected:
                mismatches.append(
                    f"{path.name}: {key}: got {localized_ph[key]}, expected {expected}"
                )

    assert not mismatches, "Translation placeholder mismatches found:\n" + "\n".join(mismatches)
