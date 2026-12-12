"""Dormant, fail-closed Product COO admission contract.

This is a pure adapter contract, not a live GitHub check. No credential or
trusted check-app identity is provisioned in this repository yet.
"""

EXPECTED_REPOSITORY = "jtrtdhrst/zar-i-szlif"


def evaluate(evidence, *, trusted_check_app_id=None, coo_key_id=None):
    """Return an explicit decision; absent independently provisioned trust denies."""
    if not trusted_check_app_id or not coo_key_id:
        return {"decision": "DENY", "reason": "UNARMED_TRUST_NOT_PROVISIONED"}
    if not isinstance(evidence, dict):
        return {"decision": "DENY", "reason": "INVALID_EVIDENCE"}

    required = (
        "repository", "head_sha", "expected_head_sha", "check_app_id",
        "signature_valid", "signer_key_id", "authorization_valid",
        "authorization_unexpired", "authorization_not_revoked",
        "watched_uuids_match", "required_checks_pass", "independent_cto_approved",
        "security_hold_clear",
    )
    if any(key not in evidence for key in required):
        return {"decision": "DENY", "reason": "INCOMPLETE_EVIDENCE"}
    if evidence["repository"] != EXPECTED_REPOSITORY:
        return {"decision": "DENY", "reason": "WRONG_REPOSITORY"}
    if evidence["check_app_id"] != trusted_check_app_id:
        return {"decision": "DENY", "reason": "UNTRUSTED_CHECK_APP"}
    if evidence["head_sha"] != evidence["expected_head_sha"]:
        return {"decision": "DENY", "reason": "STALE_HEAD"}
    if evidence["signer_key_id"] != coo_key_id or evidence["signature_valid"] is not True:
        return {"decision": "DENY", "reason": "UNTRUSTED_SIGNATURE"}
    if evidence["authorization_valid"] is not True:
        return {"decision": "DENY", "reason": "AUTHORIZATION_INVALID"}
    if evidence["authorization_unexpired"] is not True:
        return {"decision": "DENY", "reason": "AUTHORIZATION_EXPIRED"}
    if evidence["authorization_not_revoked"] is not True:
        return {"decision": "DENY", "reason": "AUTHORIZATION_REVOKED"}
    for field in ("watched_uuids_match", "required_checks_pass", "independent_cto_approved", "security_hold_clear"):
        if evidence[field] is not True:
            return {"decision": "DENY", "reason": field.upper() + "_NOT_CONFIRMED"}
    return {"decision": "ALLOW", "reason": "EXPLICIT_TESTED_EVIDENCE"}
