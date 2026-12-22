"""Offline test fakes for the custom Telegram bot connector."""

import json
import sys
import types


def install_fake_credentials(surrogate="surr:test"):
    """Install a fake dynamic_credentials module into sys.modules."""
    module = types.ModuleType("dynamic_credentials")

    def dynamic_credential_entry(cred):
        return {"surrogate": surrogate, "placement": {"url_path_segment": True}}

    def read_json_response(response):
        return json.loads(response.read())

    module.dynamic_credential_entry = dynamic_credential_entry
    module.read_json_response = read_json_response
    sys.modules["dynamic_credentials"] = module
    return module
