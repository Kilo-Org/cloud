"""Shared driver pieces still used by the router study.

The historical census study paths were removed in the gateway cutover.
Only the pinned resources, the native input bound, and outcome
classification remain.
"""

import json

import modern_eval
import study

RESOURCES = {"step_limit": 60, "wall_seconds": 1800, "action_timeout_seconds": 180, "run_cost_limit_usd": "3", "max_output_tokens": 16384, "run_token_limit": 2 ** 63 - 1}


class NativeInputBound:
    def __init__(self):
        self.previous = None
        self.native = None

    def bound(self, messages):
        if self.previous is not None and self.native is not None and messages[:len(self.previous)] == self.previous:
            appended = messages[len(self.previous):]
            return sum(self.native) + sum(len(json.dumps(message, ensure_ascii=False).encode("utf-8")) + 512 for message in appended)
        return len(json.dumps(messages, ensure_ascii=False).encode("utf-8")) + 4096

    def observe(self, messages, usage):
        self.previous = json.loads(json.dumps(messages))
        values = (usage.get("prompt_tokens"), usage.get("completion_tokens"))
        self.native = values if all(type(value) is int and value >= 0 for value in values) else None


def classify(ledger_out, run, result, timed_out):
    return study.classify_rollout(ledger_out, run, result, timed_out, modern_eval.route_unavailable)
