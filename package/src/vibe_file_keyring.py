"""Minimal JSON-file keyring backend for python-keyring.

Stores keyring entries in a plain JSON file, so a login can write the
account's own credential store (VIBE_FILE_KEYRING_PATH) without depending
on a platform keyring. Selected via
PYTHON_KEYRING_BACKEND=vibe_file_keyring.FileKeyring with this file's
directory on PYTHONPATH (the plugin's own src directory injects it).
Path override: VIBE_FILE_KEYRING_PATH.

SHIPS WITH THE PLUGIN: this module is part of the package (src/), never
hand-provisioned in ~/.vibe - a fresh install works with zero setup.
"""

import json
import os

from keyring.backend import KeyringBackend
from keyring.errors import PasswordDeleteError


class FileKeyring(KeyringBackend):
    priority = 1

    def __init__(self):
        self.path = os.environ.get(
            "VIBE_FILE_KEYRING_PATH",
            os.path.join(os.path.expanduser("~"), ".vibe", "file_keyring.json"),
        )

    def _load(self):
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:  # noqa: BLE001 - any unreadable/corrupt store is an empty keyring, matching the proven backend this ships
            return {}

    def _save(self, data):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, self.path)
        try:
            os.chmod(self.path, 0o600)
        except Exception:  # noqa: BLE001 - permissions are best-effort (Windows ACLs); the save itself succeeded
            pass

    def get_password(self, service, username):
        return self._load().get(service, {}).get(username)

    def set_password(self, service, username, password):
        data = self._load()
        data.setdefault(service, {})[username] = password
        self._save(data)

    def delete_password(self, service, username):
        data = self._load()
        if service in data and username in data[service]:
            del data[service][username]
            self._save(data)
        else:
            raise PasswordDeleteError("not found")
