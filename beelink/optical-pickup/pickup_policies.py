"""Resolve the calibrated counter geometry for each business date."""
import json
from datetime import date
from pathlib import Path
from pickup_core import require, validate_policy


class PickupPolicies:
    def __init__(self, config):
        self.default = self.read(config['policyFile'])
        self.changes = []
        for day, path in sorted(config.get('pickupPoliciesFrom', {}).items()):
            require(date.fromisoformat(day).isoformat() == day, 'invalid_policy_date')
            policy = self.read(path)
            for key in ('deviceId', 'cameraName', 'timezone'):
                require(policy[key] == self.default[key], 'pickup_policy_scope')
            self.changes.append((day, policy))

    @staticmethod
    def read(path):
        return validate_policy(json.loads(Path(path).read_text()))

    def on(self, day):
        for start, policy in reversed(self.changes):
            if start <= day:
                return policy
        return self.default
