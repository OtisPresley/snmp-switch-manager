"""GitHub API helper for Device Flow and PR generation."""
import asyncio
import os
import logging
import re
from typing import Any, Dict, Optional
import aiohttp
import base64
import json
import time

from .const import GITHUB_BRANCH

_LOGGER = logging.getLogger(__name__)

# Placeholder Client ID - User will need to provide their own or we use a default one for the app.
# For now, we use a placeholder.
GITHUB_CLIENT_ID = "Ov23liTlBABZlhQen9QI"
GITHUB_REPO = "OtisPresley/snmp-switch-manager"
GITHUB_BASE_BRANCH = GITHUB_BRANCH


def _slugify_branch(text: str) -> str:
    """Slugify text into a git-safe branch name segment."""
    text = text.lower().strip()
    text = re.sub(r"[^\w\s-]", "", text)
    text = re.sub(r"[\s_]+", "-", text)
    return text[:40]

async def request_device_code(client_id: str) -> Optional[Dict[str, Any]]:
    """Request a device code from GitHub."""
    url = "https://github.com/login/device/code"
    headers = {"Accept": "application/json"}
    payload = {"client_id": client_id, "scope": "public_repo"}
    
    async with aiohttp.ClientSession() as session:
        try:
            async with session.post(url, headers=headers, data=payload) as response:
                if response.status == 200:
                    return await response.json()
                _LOGGER.error("Failed to request device code: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error requesting device code: %s", e)
    return None

async def poll_for_token(client_id: str, device_code: str, interval: int = 5) -> Optional[str]:
    """Poll GitHub for the access token."""
    url = "https://github.com/login/oauth/access_token"
    headers = {"Accept": "application/json"}
    payload = {
        "client_id": client_id,
        "device_code": device_code,
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
    }
    
    async with aiohttp.ClientSession() as session:
        while True:
            try:
                async with session.post(url, headers=headers, data=payload) as response:
                    if response.status == 200:
                        data = await response.json()
                        if "access_token" in data:
                            return data["access_token"]
                        if "error" in data:
                            err = data["error"]
                            if err == "authorization_pending":
                                pass
                            elif err == "slow_down":
                                interval += 5
                            elif err == "expired_token":
                                _LOGGER.error("Device code expired.")
                                return None
                            else:
                                _LOGGER.error("GitHub error: %s", err)
                                return None
                    else:
                        _LOGGER.error("Failed to poll for token: %s", response.status)
                        return None
            except Exception as e:
                _LOGGER.error("Error polling for token: %s", e)
                return None
                
            await asyncio.sleep(interval)

async def get_user(token: str) -> Optional[Dict[str, Any]]:
    """Get authenticated user info."""
    url = "https://api.github.com/user"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    async with aiohttp.ClientSession() as session:
        try:
            async with session.get(url, headers=headers) as response:
                if response.status == 200:
                    return await response.json()
                _LOGGER.error("Failed to get user: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error getting user: %s", e)
    return None

async def fork_repo(token: str, repo: str) -> Optional[Dict[str, Any]]:
    """Fork a repository."""
    url = f"https://api.github.com/repos/{repo}/forks"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    async with aiohttp.ClientSession() as session:
        try:
            async with session.post(url, headers=headers) as response:
                if response.status in (200, 202):
                    return await response.json()
                _LOGGER.error("Failed to fork repo: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error forking repo: %s", e)
    return None

async def get_ref(token: str, repo: str, branch: str) -> Optional[Dict[str, Any]]:
    """Get reference SHA."""
    url = f"https://api.github.com/repos/{repo}/git/ref/heads/{branch}"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    async with aiohttp.ClientSession() as session:
        try:
            async with session.get(url, headers=headers) as response:
                if response.status == 200:
                    return await response.json()
                _LOGGER.error("Failed to get ref: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error getting ref: %s", e)
    return None

async def create_ref(token: str, repo: str, branch: str, sha: str) -> bool:
    """Create a new reference (branch)."""
    url = f"https://api.github.com/repos/{repo}/git/refs"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    payload = {
        "ref": f"refs/heads/{branch}",
        "sha": sha,
    }
    async with aiohttp.ClientSession() as session:
        try:
            async with session.post(url, headers=headers, json=payload) as response:
                if response.status == 201:
                    return True
                _LOGGER.error("Failed to create ref: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error creating ref: %s", e)
    return False

async def get_file(token: str, repo: str, path: str, ref: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Get file content."""
    url = f"https://api.github.com/repos/{repo}/contents/{path}"
    if ref:
        url += f"?ref={ref}"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    async with aiohttp.ClientSession() as session:
        try:
            async with session.get(url, headers=headers) as response:
                if response.status == 200:
                    return await response.json()
                _LOGGER.error("Failed to get file: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error getting file: %s", e)
    return None

async def update_file(token: str, repo: str, path: str, branch: str, sha: str, content_base64: str) -> bool:
    """Update a file."""
    url = f"https://api.github.com/repos/{repo}/contents/{path}"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    payload = {
        "message": f"Update {path}",
        "content": content_base64,
        "sha": sha,
        "branch": branch,
    }
    async with aiohttp.ClientSession() as session:
        try:
            async with session.put(url, headers=headers, json=payload) as response:
                if response.status == 200:
                    return True
                _LOGGER.error("Failed to update file: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error updating file: %s", e)
    return False

async def create_pull_request(token: str, repo: str, base: str, head: str, title: str, body: str) -> bool:
    """Create a pull request."""
    url = f"https://api.github.com/repos/{repo}/pulls"
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    payload = {
        "title": title,
        "body": body,
        "head": head,
        "base": base,
    }
    async with aiohttp.ClientSession() as session:
        try:
            async with session.post(url, headers=headers, json=payload) as response:
                if response.status == 201:
                    return True
                _LOGGER.error("Failed to create PR: %s", response.status)
        except Exception as e:
            _LOGGER.error("Error creating PR: %s", e)
    return False

def _normalize_vendor_casing(raw_vendor: str) -> str:
    """Pre-normalize casing against existing vendors.json in executor."""
    vendors_path = os.path.join(os.path.dirname(__file__), "database", "vendors.json")
    if os.path.exists(vendors_path):
        try:
            with open(vendors_path, "r", encoding="utf-8") as f:
                v_data = json.load(f)
                for v_item in v_data.get("vendors", []):
                    if v_item.get("name", "").lower().strip() == raw_vendor.lower():
                        return v_item["name"]
        except Exception:
            pass
    return raw_vendor


async def submit_override(token: str, feature: str, override_data: Dict[str, Any]) -> bool:
    """Full flow to submit an override as a PR."""
    repo = GITHUB_REPO
    base_branch = GITHUB_BASE_BRANCH
    
    # Pre-normalize casing against existing vendors.json in executor
    raw_vendor = override_data.get("vendor", "").strip()
    if raw_vendor:
        loop = asyncio.get_running_loop()
        override_data["vendor"] = await loop.run_in_executor(None, _normalize_vendor_casing, raw_vendor)

    
    # 1. Get user info
    user_info = await get_user(token)
    if not user_info:
        return False
    username = user_info["login"]
    
    # 2. Fork repo
    forked_repo = await fork_repo(token, repo)
    if not forked_repo:
        return False
    
    # Wait for fork to be ready (GitHub takes a few seconds)
    await asyncio.sleep(2)
    
    # 3. Get latest commit of target branch
    ref_data = await get_ref(token, repo, base_branch)
    if not ref_data:
        return False
    sha = ref_data["object"]["sha"]
    
    # 4. Create a new branch in the fork
    if feature == "interface_filters":
        slug = _slugify_branch(override_data.get("label", "filter"))
        branch_name = f"override-{feature}-{slug}-{int(time.time())}"
    elif feature == "interface_classification":
        tok = override_data.get("token", "token").lower().replace(" ", "-")
        branch_name = f"override-{feature}-{tok}-{int(time.time())}"
    else:
        vendor = override_data.get("vendor", "unknown").lower().replace(" ", "-")
        branch_name = f"override-{feature}-{vendor}-{int(time.time())}"
    fork_full_name = f"{username}/snmp-switch-manager"
    
    ref_created = await create_ref(token, fork_full_name, branch_name, sha)
    if not ref_created:
        return False
        
    # 5. Get file content from ORIGINAL repo
    file_path = f"custom_components/snmp_switch_manager/database/{feature}.json"
    file_data = await get_file(token, repo, file_path, ref=base_branch)
    if not file_data:
        return False
        
    # Decode content
    content_str = base64.b64decode(file_data["content"]).decode("utf-8")
    try:
        db = json.loads(content_str)
    except Exception:
        db = {}
        
    if not isinstance(db, dict):
        db = {}
        
    if feature != "interface_classification":
        items = db.setdefault(feature, [])
        if not isinstance(items, list):
            items = []
            db[feature] = items

    if feature == "interface_classification":
        token_type = override_data.get("type", "virtual_tokens")
        new_token = override_data.get("token", "").strip().lower()
        if token_type not in ["virtual_tokens", "physical_tokens"]:
            _LOGGER.error("Invalid token type for interface classification: %s", token_type)
            return False
        if not new_token:
            _LOGGER.error("Empty token for interface classification")
            return False
            
        tokens_list = db.setdefault(token_type, [])
        if new_token in tokens_list:
            _LOGGER.error("Token '%s' already exists in '%s'", new_token, token_type)
            return False
        tokens_list.append(new_token)
    elif feature == "interface_filters":
        db_item = {
            "id": override_data.get("id"),
            "label": override_data.get("label"),
            "vendors": override_data.get("vendors", []),
            "rule_type": override_data.get("rule_type")
        }
        if "match_type" in override_data:
            db_item["match_type"] = override_data["match_type"]
        if "match_value" in override_data:
            db_item["match_value"] = override_data["match_value"]
        found_item = None
        for item in items:
            if item.get("id") == db_item["id"]:
                found_item = item
                break
        if found_item:
            _LOGGER.error("Duplicate interface filter ID detected: %s", db_item["id"])
            return False
        items.append(db_item)
    else:
        new_vendor = override_data.get("vendor", "").strip()
        
        def normalize(o: str | None) -> str:
            if not o:
                return ""
            o_str = str(o).strip()
            if o_str.startswith("."):
                return o_str[1:]
            return o_str

        # Format the item for DB
        db_item = {}
        if feature in ["cpu", "temperature", "power"]:
            db_item["oid"] = normalize(override_data.get("oid"))
        elif feature == "memory":
            db_item["type"] = override_data.get("type", "free_total")
            if db_item["type"] == "percentage":
                db_item["oid"] = normalize(override_data.get("oid"))
            else:
                db_item["oid_free"] = normalize(override_data.get("oid_free"))
                db_item["oid_total"] = normalize(override_data.get("oid_total"))
        elif feature == "fans":
            db_item["oid_rpm"] = normalize(override_data.get("oid_rpm"))
            db_item["oid_status"] = normalize(override_data.get("oid_status"))
        elif feature == "psu":
            db_item["oid_status"] = normalize(override_data.get("oid_status"))
        elif feature == "poe":
            db_item["oid_budget"] = normalize(override_data.get("oid_budget"))
            db_item["oid_used"] = normalize(override_data.get("oid_used"))
            db_item["oid_port_power"] = normalize(override_data.get("oid_port_power"))
        elif feature == "device_info":
            db_item["oid_mfg"] = normalize(override_data.get("manufacturer"))
            db_item["oid_model"] = normalize(override_data.get("model"))
            db_item["oid_firmware"] = normalize(override_data.get("firmware"))
            db_item["oid_hostname"] = normalize(override_data.get("hostname"))
            db_item["oid_uptime"] = normalize(override_data.get("uptime"))
        elif feature == "interface_errors":
            db_item["oid_in_errors"] = normalize(override_data.get("oid_in_errors"))
            db_item["oid_out_errors"] = normalize(override_data.get("oid_out_errors"))
            if override_data.get("oid_in_discards"):
                db_item["oid_in_discards"] = normalize(override_data.get("oid_in_discards"))
            if override_data.get("oid_out_discards"):
                db_item["oid_out_discards"] = normalize(override_data.get("oid_out_discards"))

        db_item["vendors"] = [new_vendor]
        db_item["method"] = override_data.get("method", "get")
        
        for k in ["scale", "scale_port", "unit", "description", "oid_state", "oid_label", "filter"]:
            if k in override_data and override_data[k] is not None:
                if k == "oid_label" or k == "oid_state":
                    db_item[k] = normalize(override_data[k])
                else:
                    db_item[k] = override_data[k]

        # Find if OID already exists
        found_item = None
        for item in items:
            if feature in ["cpu", "temperature", "power"]:
                match = bool(db_item.get("oid")) and normalize(item.get("oid")) == normalize(db_item.get("oid"))
            elif feature == "memory":
                if item.get("type", "free_total") == "percentage":
                    match = bool(db_item.get("oid")) and normalize(item.get("oid")) == normalize(db_item.get("oid"))
                else:
                    match = (bool(db_item.get("oid_free")) and normalize(item.get("oid_free")) == normalize(db_item.get("oid_free")) and 
                             bool(db_item.get("oid_total")) and normalize(item.get("oid_total")) == normalize(db_item.get("oid_total")))
            elif feature == "fans":
                match = (
                    (bool(db_item.get("oid_rpm")) and normalize(item.get("oid_rpm")) == normalize(db_item.get("oid_rpm"))) or 
                    (bool(db_item.get("oid_status")) and normalize(item.get("oid_status")) == normalize(db_item.get("oid_status")))
                )
            elif feature == "psu":
                match = bool(db_item.get("oid_status")) and normalize(item.get("oid_status")) == normalize(db_item.get("oid_status"))
            elif feature == "poe":
                match = (
                    (bool(db_item.get("oid_budget")) and normalize(item.get("oid_budget")) == normalize(db_item.get("oid_budget"))) or 
                    (bool(db_item.get("oid_used")) and normalize(item.get("oid_used")) == normalize(db_item.get("oid_used"))) or 
                    (bool(db_item.get("oid_port_power")) and normalize(item.get("oid_port_power")) == normalize(db_item.get("oid_port_power")))
                )
            elif feature == "device_info":
                match = (
                    (bool(db_item.get("oid_mfg")) and normalize(item.get("oid_mfg")) == normalize(db_item.get("oid_mfg"))) or
                    (bool(db_item.get("oid_model")) and normalize(item.get("oid_model")) == normalize(db_item.get("oid_model"))) or
                    (bool(db_item.get("oid_firmware")) and normalize(item.get("oid_firmware")) == normalize(db_item.get("oid_firmware"))) or
                    (bool(db_item.get("oid_hostname")) and normalize(item.get("oid_hostname")) == normalize(db_item.get("oid_hostname"))) or
                    (bool(db_item.get("oid_uptime")) and normalize(item.get("oid_uptime")) == normalize(db_item.get("oid_uptime")))
                )
            elif feature == "interface_errors":
                match = (
                    bool(db_item.get("oid_in_errors"))
                    and normalize(item.get("oid_in_errors")) == normalize(db_item.get("oid_in_errors"))
                    and bool(db_item.get("oid_out_errors"))
                    and normalize(item.get("oid_out_errors")) == normalize(db_item.get("oid_out_errors"))
                )
            else:
                match = False

            if match:
                found_item = item
                break

        if found_item:
            existing_vendors = [v.lower() for v in found_item.get("vendors", [])]
            if new_vendor.lower() in existing_vendors:
                _LOGGER.error("Duplicate override detected for feature %s: OID and vendor %s already exists", feature, new_vendor)
                return False
            found_item.setdefault("vendors", []).append(new_vendor)
        else:
            items.append(db_item)
    
    # Encode back
    new_content = json.dumps(db, indent=2)
    new_content_base64 = base64.b64encode(new_content.encode("utf-8")).decode("utf-8")
    
    # Get SHA of file in the fork on the new branch
    fork_file_data = await get_file(token, fork_full_name, file_path, ref=branch_name)
    if not fork_file_data:
        return False
    file_sha = fork_file_data["sha"]
    
    # 6. Update file in the fork
    updated = await update_file(token, fork_full_name, file_path, branch_name, file_sha, new_content_base64)
    if not updated:
        return False
        
    # 7. Create Pull Request
    if feature == "interface_filters":
        pr_title = f"Add interface_filters rule: {override_data.get('label', 'new filter')}"
    elif feature == "interface_classification":
        pr_title = f"Add interface_classification token: {override_data.get('token', 'new token')}"
    else:
        pr_title = f"Add {feature} override for {override_data.get('vendor', 'Unknown')}"
    pr_body = f"Automated PR from SNMP Switch Manager.\n\nAdded override:\n```json\n{json.dumps(override_data, indent=2)}\n```"
    
    pr_created = await create_pull_request(token, repo, base_branch, f"{username}:{branch_name}", pr_title, pr_body)
    
    return pr_created
