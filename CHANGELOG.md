# Changelog

All notable changes to this project will be documented in this file.

> 📌 See also: [`ROADMAP.md`](./ROADMAP.md) for planned features and release targets.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.7.0] - 2026-12-31

### 🐛 Fixed
- 🧹 **PySNMP 7.x Transport Dispatcher Cleanup (`snmp.py`)**: Preferred `pysnmp` 7.x snake_case `engine.transport_dispatcher` and `dispatcher.close_dispatcher()` in `SwitchSnmpClient.async_close()`, falling back to legacy camelCase aliases (`transportDispatcher` / `closeDispatcher`) for clean UDP socket teardown without deprecation warnings.

### ⚡ Improved
- 🔇 **Scoped PySNMP AES-CFB Deprecation Filter (`snmp_compat.py`)**: Added a narrow `warnings.filterwarnings` rule scoped to `pysnmp.proto.secmod.*` to silence noisy upstream `cryptography` 50.x AES-CFB deprecation warnings in Home Assistant logs.

---

## [0.6.22] - 2026-12-30

### 🐛 Fixed
- 🛡️ **Optional `ifXTable` Walk Timeout Isolation (`features/interfaces.py`, `snmp.py`)**: Separated mandatory RFC 1213 `ifTable` columns (`ifIndex`, `ifDescr`, `ifType`, `ifAdminStatus`, `ifOperStatus`, `ifSpeed`) from optional RFC 2863 `ifXTable` columns (`ifName`, `ifAlias`, `ifConnectorPresent`, `ifHighSpeed`) during `poll_interfaces()`. Optional static columns now fall back to individual per-column walks on `SnmpConnectionError` (while propagating `SnmpAuthError`), and a failing `ifHighSpeed` walk falls back to core `ifTable` and disables `ifHighSpeed` for the rest of the session ([Discussion #120](https://github.com/OtisPresley/snmp-switch-manager/discussions/120)).
- 🧩 **Bandwidth & Interface Error Interface Fallback (`features/bandwidth.py`, `features/interface_errors.py`)**: Fell back to `display_name` and `descr` when `ifName` (`name`) is absent so ports remain selectable on switches without `ifXTable`.
- 🔌 **Per-OID PoE & Per-Feature Environmental Resilience (`features/poe.py`, `features/cpu.py`, `features/memory.py`, `features/power.py`, `features/temperature.py`, `snmp.py`)**: Isolated PoE walks per OID, guarded vendor CPU/memory/power/temperature OIDs (including optional temperature `oid_label` walks) so timeouts preserve collected data or fall through to `HOST-RESOURCES-MIB`, and isolated each environmental poller in `async_poll()` while keeping `SnmpAuthError` propagation intact.
- 🧹 **SNMP Engine Cleanup on Failed Setup (`__init__.py`)**: Called `await client.async_close()` when `async_initialize()` or `async_config_entry_first_refresh()` fails so `ConfigEntryNotReady` retries do not leak `SnmpEngine` UDP sockets, and cleared persisted adaptive timeout state in `async_remove_entry()`.

### ⚡ Improved
- ⏱️ **Adaptive SNMP Timeout & Retry Controller (`snmp_compat.py`, `snmp.py`, `__init__.py`, `features/device_info.py`, `features/interfaces.py`)**: Replaced the fixed `1.5s × 1` timeout with a per-device AIMD + EWMA-RTT controller (`timeout ∈ [1.5s, 5.0s]`, `retries ∈ [1, 3]`) that stays fast on healthy LAN switches, scales up automatically on timeouts or high RTT, gently decays after sustained clean responses, persists across `ConfigEntryNotReady` retries, and retries once immediately during startup warmup ([Discussion #120](https://github.com/OtisPresley/snmp-switch-manager/discussions/120)). Optional MIB/feature calls are scoped with `optional_snmp()` so unsupported OID timeouts never inflate a switch's timeout.
- 🪵 **Per-OID Timeout Debug Logging (`snmp_compat.py`)**: Logged the failing `base_oid` / `current_oid` at `DEBUG` level before raising `SnmpConnectionError` on `GETNEXT` timeouts and when falling back from `GETBULK` to `GETNEXT`.
- 🏷️ **Single-Source Dynamic Card Versioning (`frontend.py`, `frontend/snmp-switch-manager-card.js`, `frontend-card/src/card.js`)**: Replaced hardcoded version strings with an executor-backed `manifest.json` fallback in `frontend.py` and `import.meta.url` `?v=` parsing in the card bundle (also syncing the `window.customCards` duplicate guard into `frontend-card/src/card.js`).

---

## [0.6.21] - 2026-12-29

### 🐛 Fixed
- 🛡️ **Optional ENTITY-MIB & Legacy IPv4 Walk Timeout Resilience (`features/device_info.py`, `features/ipv4.py`)**: Caught `SnmpConnectionError` on the optional `OID_entPhysicalModelName` (`1.3.6.1.2.1.47.1.1.1.1.13`) walk during `initialize_device_info()` and on the legacy `OID_ipAdEnt*` walks during `poll_ipv4()` (while still propagating `SnmpAuthError`), fixing setup failures on switches such as the TP-Link `T1500G-8Tv2` that time out on unsupported MIB subtrees ([Discussion #120](https://github.com/OtisPresley/snmp-switch-manager/discussions/120)).
- ⚡ **Deferred `GETBULK` Fallback Latch (`snmp_compat.py`)**: Only remember `_ssm_no_bulk = True` after the `GETNEXT` fallback walk succeeds so a timeout on an unsupported OID does not permanently disable fast `GETBULK` polling for supported tables.

### ⚡ Improved
- 🧩 **Reliable Lovelace Card Auto-Registration (`frontend.py`, `frontend/snmp-switch-manager-card.js`)**: Switched card registration from `lovelace.resources` mutation to Home Assistant's `add_extra_js_url()` so the card loads automatically in both Storage and YAML dashboard modes, and guarded `window.customCards.push(...)` against duplicate entries when a manual resource already exists.

---

## [0.6.20] - 2026-12-29

### ✨ Added
- 🔐 **SNMPv3 AES-128 Privacy Support (`config_flow.py`, `options_flow/__init__.py`, `const.py`, `translations/*.json`)**: Exposed `AES-128` (`SNMPV3_PRIV_AES`) in the SNMPv3 setup and connection options privacy protocol selectors, sharing `SNMPV3_PRIVACY_SELECTOR` across both flows and updating all localized descriptions ([PR #119](https://github.com/OtisPresley/snmp-switch-manager/pull/119)).

### ⚡ Improved
- 🌐 **Standardized Translations Directory**: Removed the redundant `custom_components/snmp_switch_manager/strings/` directory in favor of `translations/*.json`.

---

## [0.6.19] - 2026-12-12

### ✨ Added
- 🔑 **SNMP v1 Support (`const.py`, `features/auth.py`, `snmp_compat.py`, `config_flow.py`, `options_flow/__init__.py`, `strings/*.json`, `translations/*.json`)**: Added `SNMP v1` (`mpModel=0`) as a selectable SNMP version during setup and in device options, automatically bypassing `GETBULK` in favor of `GETNEXT` walks for SNMPv1-only switches, and updated all localized setup/options strings to reflect `SNMP v1 / v2c` ([Discussion #117](https://github.com/OtisPresley/snmp-switch-manager/discussions/117)).

---

## [0.6.18] - 2026-12-06

### 🐛 Fixed
- 🌐 **Localized Translation Placeholder Parity (`translations/*.json`)**: Added the missing `{network_manager_url}` placeholder and localized companion integration note to `options.step.device_options.description` across all 9 non-English translation files (`de`, `es`, `fr`, `it`, `nl`, `pl`, `zh`, `zh-Hans`, `zh-Hant`), resolving Home Assistant translation placeholder validation warnings ([#114](https://github.com/OtisPresley/snmp-switch-manager/issues/114)).
- 🧪 **Translation Parity Regression Tests (`tests/test_translations.py`)**: Added unit tests enforcing placeholder parity between `en.json` and all localized translation files.

---

## [0.6.17] - 2026-11-30

### Fixed
- 🔌 **PoE Power Precision & Per-Port Scaling (`features/poe.py`, `sensor/poe.py`, `options_flow/overrides_power.py`)**: Preserve decimal precision when parsing PoE power measurements (`_parse_power`), add configurable `scale_port` (default `1000.0` for mW; `1.0` for switches reporting Watts, also supported in community OID PR submissions and all translations), and set `_attr_suggested_display_precision = 1` on `PoEPowerSensor` ([#111](https://github.com/OtisPresley/snmp-switch-manager/pull/111), thanks `@gianlucagiacometti`).
- 📘 **Options Menu Documentation Placeholders (`options_flow/__init__.py`)**: Inject documentation guide URL placeholders in `async_show_menu()` as well as `async_show_form()` so menu descriptions render links properly ([#111](https://github.com/OtisPresley/snmp-switch-manager/pull/111)).
- 🧹 **Interface Error & Discard Filtering (`sensor/__init__.py`)**: Shared the standard interface filtering helper (`_select_sensor_if_indexes`) between Bandwidth and Interface Errors so unused/empty Port-Channel interfaces (e.g. `Po1`–`Po128` without an IP or alias) are skipped identically across both features.

---

## [0.6.16] - 2026-11-30

### Fixed
- ⚡ **Sequential PoE SNMP Requests (`features/poe.py`)**: Execute PoE SNMP requests sequentially instead of via `asyncio.gather()` to prevent SNMP timeouts and missing entities on constrained switch agents (such as the D-Link DGS-1210-10P) when PoE statistics and PoE control loops are enabled simultaneously ([#110](https://github.com/OtisPresley/snmp-switch-manager/pull/110), thanks `@gianlucagiacometti`).

---

## [0.6.15] - 2026-11-22

### Added
- 📈 **Interface Error & Discard Rate Sensors & Attributes (`errors/s`, `packets/s`)**: Added delta/rate tracking (`_counter32_delta` with reset vs. 32-bit wrap guard) in `features/interface_errors.py`, `InterfaceErrorRateSensor` (`MEASUREMENT` in `errors/s` / `packets/s`, plus `delta` attribute) in `sensor/interface_errors.py`, `RX Errors/s` / `TX Errors/s` / `RX Discards/s` / `TX Discards/s` attributes in `switch/admin.py`, and combined `<rate>/s (<total>)` display + a **Metric** selector in the Lovelace card Graph modal to switch between **Bandwidth**, **Errors**, and **Discards** ([#109](https://github.com/OtisPresley/snmp-switch-manager/issues/109)).

---

## [0.6.12] - 2026-11-17

### Added
- 🛡️ **Interface Error & Discard Counters (`ifInErrors` / `ifOutErrors` & optional `ifInDiscards` / `ifOutDiscards`)**: Added vendor-agnostic per-interface error and discard counter polling (`features/interface_errors.py`), diagnostic `TOTAL_INCREASING` sensors (`sensor/interface_errors.py`), port entity attributes (`switch/admin.py`), `database/interface_errors.json`, Options Flow submenu under **Manage Interfaces → Interface Errors** (with enable/mode, discards toggle, poll interval, include/exclude rules, icon overrides, and OID override + community GitHub PR submission), and Lovelace card port details display ([#109](https://github.com/OtisPresley/snmp-switch-manager/issues/109)).

---

## [0.6.11] - 2026-10-31

### Fixed
- ⚡ **Graceful SNMP End-of-MIB Boundary Timeout Handling (`snmp_compat.py`)**: Fixed an issue where switches with buggy SNMP agent firmware (such as MikroTik CSS326 running SwOS v2.18) drop requests or time out when advancing past the final entry of a MIB table (e.g. `ifAlias`) instead of returning `endOfMibView`. Single-row GETNEXT walks (`_do_next_walk_one`) now recognize trailing timeouts when rows have already been collected, treating them as the natural end of the table and preserving all retrieved data rather than aborting with `SnmpConnectionError` ([#108](https://github.com/OtisPresley/snmp-switch-manager/issues/108)).

---

## [0.6.10] - 2026-10-17

### Fixed
- 🔌 **MikroTik SFP/SFP+ Port Classification (`helpers.py` & `database/interface_classification.json`)**: Added `"sfp"` to `physical_tokens` and fallback `_PHYSICAL_NAME_TOKENS`. Fixes an issue where MikroTik RouterOS SFP+ ports outside of a bridge (e.g. `sfp-sfpplus1`, routed trunks, or unpopulated cages) were classified as `Port Type: unknown` and omitted from the frontend card ([#106](https://github.com/OtisPresley/snmp-switch-manager/issues/106)).

### Added
- 🎛️ **Card Physical Interfaces Override (`physical_overrides`)**: Added `physical_overrides` configuration option and visual editor controls to `snmp-switch-manager-card`. Allows users to explicitly designate interfaces as physical, forcing them to render on the switch faceplate even if the device's SNMP MIB or heuristic classifies them as `unknown` or virtual.

---

## [0.6.9] - 2026-09-29

### Fixed
- 🌐 **IPv4 Route Subnet Netmask Precedence & Default Route Exclusion (`features/ipv4.py`)**: Route-based netmask inference now preserves valid interface masks previously parsed from `ipAdEntNetMask` rather than unconditionally overwriting them. Additionally, default routes (`0.0.0.0/0`, `bits == 0`) are ignored so interface addresses without a more specific route are no longer assigned an invalid `/0` netmask ([#104](https://github.com/OtisPresley/snmp-switch-manager/issues/104)).
- 🏷️ **Vendor Firmware & Manufacturer Preservation (`features/device_info.py`)**: Prevented subsequent coordinator poll cycles from overwriting vendor-specific firmware versions and manufacturers obtained via private/standard OIDs with `None` or inaccurate generic `sysDescr` parsing. Cached vendor-specific values now take precedence over generic comma-split fallback parsing, and `_vendor_oids_fetched` is marked properly upon initialization ([#105](https://github.com/OtisPresley/snmp-switch-manager/issues/105)).

---

## [0.6.8] - 2026-09-26

### Fixed
- 📊 **Bandwidth Attributes Mode (`features/bandwidth.py`)**: Fixed an issue where interface entities did not expose RX/TX throughput and total attributes when configured in `attributes` mode because `bw_enabled` and `bw_mode` were not set in the coordinator cache. In addition, clearing stale bandwidth data when bandwidth polling is disabled and defaulting `CONF_BW_MODE` to `BW_MODE_SENSORS` ensures reliable mode handling ([#101](https://github.com/OtisPresley/snmp-switch-manager/issues/101)).
- 🌡️ **Temperature Polling `invalid_values` & Range Validation (`features/temperature.py`)**: Added support for filtering raw sensor sentinel values specified in `invalid_values` (such as `65535` for disconnected H3C sensors) and added strict `[-20.0, 100.0]` °C temperature range validation (with support for item-specific range overrides) across both table walk and single GET polling paths ([#102](https://github.com/OtisPresley/snmp-switch-manager/issues/102)).
- 🔄 **Database Updater Missing Topology Files (`db_updater.py`)**: Updated the automatic database updater to include topology files (`arp.json`, `base_mac.json`, `fdb.json`, `lldp.json`) and dynamically discover any JSON database files present in the `database/` directory, ensuring all current and future definitions receive upstream updates ([#103](https://github.com/OtisPresley/snmp-switch-manager/issues/103)).

---

## [0.6.7] - 2026-09-20

### Fixed
- ⚡ **GETBULK Timeout Fallback (`snmp_compat.py`)**: Fixed an issue where switches whose firmware silently drops SNMPv2c `GetBulkRequest` packets (such as Realtek-based models like the Intellinet 560559 V3) would encounter repeated request timeouts and fail to initialize. The table walk engine now catches non-auth timeouts, remembers that bulk requests are unsupported on the agent, and seamlessly falls back to standard GETNEXT walks. Also added single-OID fallback for chunked GET requests ([#100](https://github.com/OtisPresley/snmp-switch-manager/issues/100)).
- 🐛 **`ifConnectorPresent` OID Typo**: Corrected `OID_ifConnectorPresent` in `const.py` from `1.3.6.1.2.1.31.1.1.1.10` (`ifHCOutOctets`) to the standard RFC 2863 OID `1.3.6.1.2.1.31.1.1.1.17`. Restores accurate connector presence detection for physical switch ports ([#98](https://github.com/OtisPresley/snmp-switch-manager/issues/98)). Thanks to @hf7a!
- 🕒 **Database Updater Startup & Network Resilience**: Deferred the initial database update check from 10s to 60s after Home Assistant startup to allow network and DNS services to settle, added request timeouts (15s total, 5s connect), and converted transient offline/timeout errors to warnings.

### Added
- 🎛️ **Intellinet Vendor Detection & Private PoE MIB Support**: Added enterprise OID mapping for Intellinet Network Solutions (`45855` / `1.3.6.1.4.1.45855`) to `vendors.json` and support for Intellinet private per-port PoE power reporting (`1.3.6.1.4.1.54367.1.2.2.4.4.1.3`) to `poe.json` ([#99](https://github.com/OtisPresley/snmp-switch-manager/issues/99)). Thanks to @jamesleroy03!

---

## [0.6.6] - 2026-09-19

### Improved
- ⚡ **GETBULK Table Walking (`_do_bulk_walk` & `_async_walk_many`)**: Replaced one-row-at-a-time GETNEXT walks with multi-row, multi-column GETBULK requests for interface tables, entity sensors, and storage metrics. Features adaptive budget halving for agents returning `tooBig`/`genErr`, seamless GETNEXT fallback from the current cursor for agents lacking GETBULK support, and protection against subtree bleeding and non-advancing loops. System info (`sysDescr`, `sysName`, `sysContact`, `sysLocation`) is now batched with `sysUpTime` (every 5 min) in a single request instead of five individual GETs every 10 seconds. Dramatically reduces SNMP round-trips (e.g. 756 to 13 requests on 188-port switches) and Home Assistant event loop CPU decoding load ([#96](https://github.com/OtisPresley/snmp-switch-manager/pull/96)). Huge thanks to @davidcoulson!
- ⏱️ **Staggered Multi-Switch Polling (`stagger.py`)**: Evenly distributes coordinator poll schedules across the update interval when multiple switches are configured, preventing them from synchronizing their SNMP queries in the same second at startup. Eliminates multi-switch event loop decoding stalls ([#97](https://github.com/OtisPresley/snmp-switch-manager/pull/97)). Huge thanks to @davidcoulson!

---

## [0.6.5] - 2026-08-27

### Fixed
- ⚡ **Card DOM Thrashing & Async Concurrency Lock**: Added animation-frame debouncing and an async concurrency render lock with a trailing execution queue to `snmp-switch-manager-card` (`frontend-card/src/card.js`). Resolves severe DOM thrashing, high browser CPU usage, and UI stuttering caused by rapid Home Assistant state updates ([#95](https://github.com/OtisPresley/snmp-switch-manager/issues/95)). Thanks to @hf7a!

---

## [0.6.4] - 2026-08-04

### Added
- 🌐 **Polish Language Translation Support**: Added full Polish (`pl`) translation and strings files across all configuration and options flow steps in both `strings/` and `translations/` directories. Thanks to @hf7a!

---

## [0.6.3] - 2026-08-02

### Added
- 🌐 **Chinese Language Translation Support**: Added full Chinese (Simplified `zh-Hans`, Traditional `zh-Hant`, and generic `zh`) translation and strings files across all configuration and options flow steps in both `strings/` and `translations/` directories.
- 🗺️ **Topology OID Overrides**: Added options flow forms and database schemas for custom LLDP, FDB, ARP, and Base MAC OID overrides.
- 🌐 **Localized Feature Strings & Translations**: Updated descriptions and options flow strings for new OID overrides across all supported languages (DE, EN, ES, FR, IT, NL, ZH) in `strings/` and `translations/` directories.

---

## [0.6.2] - 2026-07-06

### Added
- 🎛️ **Memory Usage Percentage OID Override**: Added a new optional "Memory Usage Percentage OID" field to the memory override form. The polling backend now supports single-percentage memory OID overrides, translating the value into virtual total/free memory sizes to maintain compatibility with existing sensors.
- 🌐 **Localized Memory Percentage Override Strings**: Added translation strings and updated descriptions for the new memory OID fields and errors across all supported languages (DE, EN, ES, FR, IT, NL) in both `strings/` and `translations/` directories.

### Fixed
- 🐛 **Legacy PySNMP Fallback Compatibility**: Corrected import and function wrappers in the legacy PySNMP/PySNMP-lextudio compatibility fallback layer (`snmp_compat.py`), resolving a startup initialization crash (`ImportError`) when falling back to legacy PySNMP libraries.
- ⚡ **PoE Polling GET Method Support**: Enabled GET-method queries for PoE budget and used power OIDs (in addition to standard WALK subtrees), correcting an issue where scalar PoE usage OIDs returned 'Unknown'.
- 🛡️ **Conditional Duplicate OID Checks**: Restructured duplicate OID checks to run only when the user chooses to share the OID with the community (`share_with_community: true`). This resolves an issue where users were blocked from overriding scale or parameters for OIDs already in the built-in database.
- 🎛️ **Consistent Form Pre-population**: Fixed options flow form pre-population defaults to resolve OIDs matching the device's active vendor (or Standard fallback) instead of picking the first database entry. Restored pre-populating scale factor values for memory, fans, temperature, power, and PoE override forms.

---

## [0.6.1] - 2026-07-02

### Added
- 📦 **Embedded Lovelace Companion Card**: Bundled the `snmp-switch-manager-card` directly inside the integration repo, serving it on startup and automatically registering it as a Lovelace resource (for storage dashboards).
- 🛠️ **Card Build Toolchain Integration**: Moved the card's source code and compilation scripts under `frontend-card/` in the integration repository, making it straightforward to edit and rebuild the card bundle locally.

---

## [0.6.0] - 2026-06-10

### Added

* 🔌 **Connection Loss & Graceful Offline Handling:** Integrated robust exception raising (`SnmpConnectionError`), startup retry lifecycle (`ConfigEntryNotReady`), runtime polling failure (`UpdateFailed`), and self-healing persistent notifications with custom offline switch imagery.
* 🎛️ **100% Modular, Database-Driven Interface Filters:** Migrated all built-in vendor interface filter rules (Cisco SG, Junos, pfSense, CPU pseudo-interfaces) from hardcoded Python code into the dynamic `interface_filters.json` database. A fully vendor-agnostic match engine dynamically interprets these filters based on interface names, state, and IP configurations, enabling seamless community-driven filter contributions and automatic updates without code changes.
* 🔌 **Dynamic Port Classification Schema:** Shifted absolute standard MIB type virtual indicators into `interface_classification.json` under `"virtual_iftypes"`, enabling dynamic customization of hardware port classification rules.
* 🕒 **Scheduled Background Database Auto-Updater:** Automates downloading of system OIDs, filters, and classifications for all **12 database files** from the main repository branch every 6 hours. Performs structural JSON validation and immediately applies updates to running switch/sensor entities within 2 seconds without an HA restart.
* 🔌 **Power over Ethernet (PoE) Control Loops & overrides:** Introduced admin-control toggles for PoE power allocation per physical interface using standard MIB structures. Added full support for custom PoE OID overrides (`Admin state OID` and `Power priority OID`) via the Options Flow forms and database overrides inside `poe.json`.
* 📏 **Dynamic Telemetry Scaling Factors:** Enabled fully custom numeric multipliers (e.g., `0.1` or `1.0`) across all hardware sensors (CPU, Memory, PSU, Fans, PoE, Temp) dynamically from the Home Assistant options flow overrides.
* 🎛️ **Advanced Feature & System OID Overrides:** A brand new, beautifully structured overrides panel under **Device Options**. You can now override custom OIDs for CPU, Memory, Temperature, Fans, PSUs, PoE, and Device Diagnostics (including `Contact`, `Name`, and `Location` OIDs cached inside `device_info.json`) with built-in validation.
* ⚡ **GitHub Community Submissions:** Submit your verified custom OID overrides directly to the public repository from the Home Assistant UI via simple GitHub device authentication to help others.
* 🛠️ **System Mutation & Port Control Services:** Added new administrative control services to manage switch parameters directly from Home Assistant:
  * `set_port_admin_status`: Set standard interface admin status (Up/Down) via target switches.
  * `set_poe_port_admin`: Set PoE port admin status (Auto/Off) on PoE switches.
  * `set_poe_port_priority`: Set PoE power priority allocation (Critical/High/Low) on PoE select entities.
  * `set_system_name`, `set_system_contact`, and `set_system_location`: Modify SNMP system identifiers dynamically, fully integrated with custom OID overrides.
* 🛡️ **Community PR Attestation Pipelines:** Added three Attestation Checkbox confirmations requiring users to verify their filters/tokens are generic, tested, and beneficial to all users before submitting to the repository.
* 📦 **Modular Refactored Settings:** The options flow is now fully split into responsive submenus (Interfaces, Bandwidth, Environmentals, Connection & Name, and Feature Overrides) for an incredibly fast and clean configuration experience.
* 🌐 **Perfect Translation Sync:** Localized all new community filter, classification token options flows, custom PoE overrides, and system OID override settings across **German, Spanish, French, Italian, and Dutch** inside both `strings/` and `translations/` subdirectories.
* 🔌 **Standard MIB-Based Interface Classification:** Integrated parallel polling of standard MIB-II `ifConnectorPresent` (`1.3.6.1.2.1.31.1.1.1.10`) TruthValues to automatically and accurately classify physical (RJ45/SFP) hardware ports vs virtual interfaces (VLANs, Tunnels, Loopbacks, LAGs), with immediate, robust fallback to rule-matching and database classifications when legacy hardware is encountered.

### Fixed

* 🔌 **Dynamic Port Speed Telemetry:** Resolved a bug where switch port physical link speed attributes and sensors were only walked once at startup, causing their values to remain frozen at the initial speed when physical link renegotiation occurred (e.g. toggling from 1 Gbps to 100 Mbps). Moved physical link speed polling (`ifSpeed` and `ifHighSpeed`) to the dynamic/always-polled telemetry loop and added automatic stale value pruning to dynamically update interface speed attributes and sensors in real-time.
* 📈 **Throughput Sensor Negative Values on Switch Reboot:** Resolved an issue where 64-bit High Capacity (HC) counters yielded negative throughput rates following a switch reboot or counter reset. The bandwidth polling loop now gracefully returns `None` for rates when a negative delta is detected and updates the baseline, allowing positive rate calculations to resume cleanly on the very next poll.
* ⚡ **SNMP Polling Error Isolation:** Isolated optional secondary polling features (PoE and environmental/hardware metrics) inside `try...except` blocks. If any sub-poll times out or fails (highly common on sluggish switches under load), it will no longer crash the entire coordinator update cycle, preventing switch interface entities and attributes from freezing with stale timestamps.
* 🔌 **Standard PoE OIDs:** Corrected a critical typo in standard `POWER-ETHERNET-MIB` OIDs (`OID_pethPsePortAdminEnable`, `OID_pethPsePortActualPower`, `OID_pethPsePortPowerPriority`) which queried with an extra `.1` segment. This was preventing PoE control loops and switches from being successfully discovered and registered on standard switches.

### Improved

* 🚀 **Extreme Startup & Reload Speeds:** Optimized SNMP walks, cached engine bindings, and parallel metadata polling reduce integration loading and reload times by over 80% on high-port switches (such as 24-port and 52-port devices).
* 📦 **Dynamic Database-Driven Naming & Classification:** Migrated static, hardcoded interface naming abbreviations and hardware-port virtual classifications into `interface_classification.json`. Naming formatting, abbreviation lookup, and classification now run 100% modularly via dynamic database configurations, falling back cleanly to static local rules only if the database is unloaded.
* 🎛️ **Device-Targeted Configuration Services:** Refactored new system mutation services to target physical **devices** instead of individual entities, with strict filtering to `snmp_switch_manager` integration instances for a highly intuitive and standard management workflow.
* 🎛️ **Consolidated Device Diagnostics:** Collapsed obsolete individual diagnostic sensors (Firmware, Manufacturer, Hostname, Model) into a single, unified Device Information sensor entity. Expanded metadata tracking to retrieve and display system `sysName`, `sysContact`, and `sysLocation` as rich attributes, significantly reducing Home Assistant entity clutter and keeping dashboards clean.
* 🧩 **100% Dynamic Database-Driven Vendor Engine:** Replaced all hardcoded vendor checks (`_is_h3c`, `_is_jtcom`, `_is_zyxel`) with a dynamic keyword and sysObjectID metadata matching system powered by `vendors.json`. This enables adding support for new vendors and custom-scaling logic dynamically without integration code modifications.
* 📦 **Modular Platform Restructuring:** Modularized switch and sensor platforms (moving entity implementations to `switch_admin.py`, `switch_poe.py`, and `sensor/info.py`), keeping files cohesive, lightweight, and strictly below the 500-line limit.
* 🛡️ **Device Registry Stability:** Restored legacy device identifier mapping to guarantee backwards compatibility and prevent Home Assistant from creating duplicate device entries when connection settings are updated.
* 🛡️ **Stack Robustness:** Resilient environmental and PoE discovery isolated on mixed-hardware stacks.

## [0.5.3-beta.4] - 2026-05-19

### Fixed

* ⚡ **now_mono Scoping Bug:** Eliminated a fatal `UnboundLocalError` inside `async_poll` occurring when Power-over-Ethernet (PoE) polling was disabled.
* 🌡️ **Comware/H3C Environmental Support:** Resolved a severe status mapping bug where normal hardware was reported as `FAILED` inside the Home Assistant GUI.
* 🏷️ **Sequential Index Mapping & Fallback Names:** Added sequential index mapping for Temperature, Fans, and PSU sensors to ensure clean names in the GUI, falling back on `entPhysicalDescr` if `entPhysicalName` returns empty strings.
* 🔋 **Environmental Isolation:** Guaranteed that CPU, Memory, Temperature, Fan, and PSU metrics are completely isolated and only processed when Environmental monitoring is enabled.

## \[0.5.3-beta.3\] - 2026-05-17

### Fixed

* ⚡ **H3C Optimizations:** Refactored sensor discovery to pre-walk physical names and read status tables directly, eliminating slow individual `GET` requests that were causing timeouts and missing sensors.

## \[0.5.3-beta.2\] - 2026-05-15

### Fixed

* 🚧 **H3C Environmentals:** Isolated hardware table discovery routines into distinct exception blocks to prevent unsupported sensors (like Temperature) from aborting the discovery of Fans and PSUs on mixed stacks. Added robust PySNMP byte decoding to prevent trailing null-bytes from breaking text matching.

## \[0.5.3-beta.1\] - 2026-05-15

### Fixed

* 🚧 **H3C Environmentals:** Fixed missing Fan, PSU, and Temperature sensors by switching discovery to `entPhysicalName` (bypassing missing Class tables) and handling label exceptions. Addressed cosmetic memory display issue.

## \[5.2.0\] - 2026-05-15

### Added

* 🚀 **PySNMP v7 Optimizations:** Fixed event-loop blocking issues by aggressively pre-warming PySNMP engine caches and forcing dictionary injection, entirely eliminating Home Assistant `asyncio` blocking `listdir` warnings on startup.
* 🌡️ **H3C Full Environmental Support:** Added full table-walking support for H3C and HP Comware switches, properly discovering and polling CPU, Memory, Temperature, Fans, and Power Supply health.

### Fixed

* 🚧 **Jt-Com / Goodtop Port Speeds:** Restored correct port speed calculation and display formatting for specialty hardware.
* 🚧 **Device Registry Stability:** Fixed a regression causing duplicate switch devices by restoring consistent unique_id anchoring.
* 🚧 **Plugin UI Data:** Restored missing port status and speed attributes required for the custom Lovelace card and plugin webpage.

## \[0.5.1\] - 2026-04-10

Special thanks to [@cerebrate](https://github.com/cerebrate) for significant architectural improvements and performance optimizations.

### Added

* 🚀 **Performance: Bulk SNMP Polling**
  * Replaced slow `GETNEXT` walks with `GETBULK` for much faster data retrieval
  * Automatic fallback to `GETNEXT` for legacy SNMPv1 devices
* ⚡ **Asynchronous Parallelization**
  * All static interface columns (Speed, Type, Alias, Name) are now fetched in parallel
  * Environmental and PoE data collection now utilizes `asyncio.gather` for simultaneous retrieval
* 🔒 **Enhanced SNMP Security & Stability**
  * Explicit detection of SNMP authentication errors with `ConfigEntryAuthFailed` integration
  * Home Assistant will now prompt for re-authentication instead of retrying silently on auth failure
* ⏱️ **Configurable Global Polling Interval**
  * Added `CONF_POLL_INTERVAL` (5s to 300s) to control the main data coordinator refresh rate
* 🛠️ **Modern Home Assistant Architecture**
  * Migrated to `entry.runtime_data` (Standard HA Pattern)
  * Properly handles transport cleanup during integration reloads via `async_close()`

### Improved

* 🧊 **Eliminated Blocking I/O**
  * Expanded MIB preloading to cover all core networking MIBs (`IF`, `ENTITY`, `BRIDGE`, `IP`, etc.)
  * Disabled filesystem-based MIB searching to prevent event-loop stalls
* 🏎️ **Startup Optimization**
  * Moved vendor-specific OID detection (Cisco, Zyxel, MikroTik) to one-time initialization
  * Throttled IPv4 address polling to 5-minute intervals to reduce unnecessary network traffic
  * Removed duplicate coordinator refreshes during platform setup
* 🧹 **Code Quality**
  * Consolidated port renaming logic into the central coordinator
  * Standardized IP address processing by moving `ipaddress` imports to module level

### Fixed

* 🚧 **Cisco CBS350 Firmware Poll:** Fixed a `TypeError` causing silent failures during firmware checks
* 🚧 **Zyxel PoE Statistics:** Corrected alignment for interface-specific PoE metrics
* 🚧 **Resource Leaks:** Fixed unclosed UDP transport handles on integration reload/removal
* 🚧 **Redundant Logic:** Removed duplicated interface name post-processing from switch entities

## \[0.5.1-beta.4\] - 2026-03-16

### Fixed

* 🚧 Support for Zyxel Interface PoE statistics

## \[0.5.1-beta.2\] - 2026-03-15

### Fixed

* 🚧 Support for Zyxel Interface PoE statistics

## \[0.5.1-beta.1\] - 2026-03-15

### Added

* ⚡ Support for Zyxel PoE

## \[0.5.0\] - 2026-01-23

### Added

* 🔐 **SNMPv3 Support**
  * Full support for **SNMP v3** with Username-based authentication, SHA/MD5, and DES
* 🧭 **Official pfSense Support**
  * Recognized as a software platform; correctly parses manufacturer and firmware
* 🎛️ **Simple Mode (Rule Helpers)**
  * Unified, simplified rule dialogs for Includes, Excludes, and Renaming

### Improved

* 🧩 **Options Flow Consistency**
  * Fixed placeholder handling and improved persistence of Device Options

## \[0.4.1\] - 2026-01-22

### Added

* 🧭 **Interface Port Type Classification** (Physical vs Virtual)
* 🎛️ **Interface IP Display Control** (Hide IPs on physical ports)
* 🌡️ **Quidway Temperature Support**
* ⚡ **Per-Port PoE Power Sensors**

## \[0.4.0\] - 2026-01-07

### Added

* 🔀 **Trunk port VLAN visibility** (Allowed/Tagged/Untagged/PVID)
* 🌡️ **Switch Environmentals** (CPU, Memory, Temp, Fans, PSU)
* ⚡ **PoE Statistics** (Budget/Used/Available)
* 📶 **Bandwidth Attributes Mode**

## \[0.3.3\] - 2025-12-25

### Added

* ⏱️ **Configurable Uptime polling interval**
* 🏷️ **Regex-based Port Name Rules**

## \[0.3.2\] - 2025-12-24

### Added

* 🧰 **Device Options panel**
* 🧩 **Per-device interface include/exclude rules**

## \[0.3.1\] - 2025-12-23

### Added

* 🎚️ Support for Mikrotik RouterOS
* ⚡ Port Speed and VLAN ID in attributes

## \[0.3.0\] - 2025-12-07

### Added

* 🎚️ Support for Cisco CBS/SG, Arista, and Juniper EX2200

## \[0.2.0\] - 2025-11-20

### Fixed

* 🚧 Refactored to work with pysnmp 7.1.24

## \[0.1.0\] - 2025-11-13

### Added

* 🔍 Initial release with automatic discovery and Lovelace card support

## \[Unreleased\]

### 🛣️ Roadmap Tracking

* 🔐 **SNMPv3 Support (Secure SNMP)**
  ✅ Completed in **v0.5.0**

### Added

* Created the initial integration
