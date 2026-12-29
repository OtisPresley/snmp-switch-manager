"""Tests for Issue #106: MikroTik SFP+ interface classification."""
import importlib.util
import json
import sys
import types
from pathlib import Path
import pytest

PKG = Path(__file__).resolve().parents[1] / "custom_components" / "snmp_switch_manager"


def _load():
    pkg = types.ModuleType("ssm_helpers_pkg")
    pkg.__path__ = [str(PKG)]
    sys.modules["ssm_helpers_pkg"] = pkg
    for name in ("const", "helpers"):
        spec = importlib.util.spec_from_file_location(f"ssm_helpers_pkg.{name}", PKG / f"{name}.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
    return sys.modules["ssm_helpers_pkg.helpers"]


helpers = _load()
classify_port_type = helpers.classify_port_type
_PHYSICAL_NAME_TOKENS = helpers._PHYSICAL_NAME_TOKENS


@pytest.fixture
def classification_db():
    db_file = PKG / "database" / "interface_classification.json"
    with open(db_file, "r", encoding="utf-8") as f:
        return json.load(f)


def test_sfp_in_physical_tokens(classification_db):
    """Verify 'sfp' exists in both interface_classification.json and fallback tokens."""
    assert "sfp" in classification_db.get("physical_tokens", [])
    assert "sfp" in _PHYSICAL_NAME_TOKENS


def test_mikrotik_sfp_classification_with_db(classification_db):
    """Verify MikroTik SFP+ interfaces are classified as physical even outside a bridge."""
    # Routed SFP+ port (is_bridge_port = False, if_type = 6 ethernetCsmacd)
    assert classify_port_type(
        if_type=6,
        name="sfp-sfpplus2",
        is_bridge_port=False,
        connector_present=None,
        classification_db=classification_db,
    ) == "physical"

    # Empty SFP+ cage
    assert classify_port_type(
        if_type=6,
        name="sfp-sfpplus1",
        is_bridge_port=False,
        connector_present=None,
        classification_db=classification_db,
    ) == "physical"

    # Standard SFP port
    assert classify_port_type(
        if_type=6,
        name="sfp1",
        is_bridge_port=False,
        connector_present=None,
        classification_db=classification_db,
    ) == "physical"

    # QSFP port
    assert classify_port_type(
        if_type=6,
        name="qsfp-plus1",
        is_bridge_port=False,
        connector_present=None,
        classification_db=classification_db,
    ) == "physical"


def test_mikrotik_sfp_classification_without_db():
    """Verify fallback _PHYSICAL_NAME_TOKENS works when classification_db is None."""
    assert classify_port_type(
        if_type=6,
        name="sfp-sfpplus2",
        is_bridge_port=False,
        connector_present=None,
        classification_db=None,
    ) == "physical"


def test_virtual_interfaces_precedence(classification_db):
    """Verify virtual interfaces still take precedence and are not misclassified."""
    # VLAN with sfp in name
    assert classify_port_type(
        if_type=6,
        name="vlan-sfp1",
        is_bridge_port=False,
        connector_present=None,
        classification_db=classification_db,
    ) == "virtual"

    # Bridge interface
    assert classify_port_type(
        if_type=6,
        name="bridge-sfp",
        is_bridge_port=False,
        connector_present=None,
        classification_db=classification_db,
    ) == "virtual"
