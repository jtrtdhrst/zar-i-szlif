"""Dormant, fail-closed COO exact-HEAD grant contract for Product.

This pure verifier never reads keys, fetches GitHub data, or activates a release.
A future trusted caller must supply independently obtained evidence and key.
"""
import hashlib
import hmac
import json
import re
from datetime import datetime, timezone

REPOSITORY = "jtrtdhrst/zar-i-szlif"
COO_ROLE = "COO"
SHA = re.compile(r"[a-f0-9]{40}\Z")


class Denied(Exception):
    """Stable fail-closed denial reason."""


def _deny(reason):
    raise Denied(reason)


def _utc(value):
    if not isinstance(value, str) or not value:
        _deny("timestamp_invalid")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        _deny("timestamp_invalid")
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        _deny("timestamp_must_be_utc")
    return parsed.astimezone(timezone.utc)


def canonical_grant_bytes(payload):
    if not isinstance(payload, dict):
        _deny("grant_malformed")
    unsigned = {key: value for key, value in payload.items() if key != "signature"}
    try:
        return json.dumps(unsigned, sort_keys=True, separators=(",", ":"),
                          ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError):
        _deny("grant_malformed")


def sign_for_test(payload, key):
    """Fixture helper only; production signing belongs to an independent COO."""
    return hmac.new(key, canonical_grant_bytes(payload), hashlib.sha256).hexdigest()


def verify(payload, *, repository, pr, head_sha, watched_uuids,
           signer_role, signer_identity, reviewer_identity, approved_sha,
           required_checks, security_hold, now, trust_key=None, revoked_ids=None,
           expected_revision=1):
    """Admit only signed grants matching independently supplied exact-head facts."""
    if not isinstance(trust_key, bytes) or not trust_key:
        _deny("trust_key_unavailable")
    if not isinstance(payload, dict):
        _deny("grant_malformed")
    signature = payload.get("signature")
    if not isinstance(signature, str) or not re.fullmatch(r"[a-f0-9]{64}", signature):
        _deny("signature_missing_or_malformed")
    expected = hmac.new(trust_key, canonical_grant_bytes(payload), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        _deny("signature_invalid")
    if security_hold is not False:
        _deny("security_hold_active_or_unknown")
    schema_version = payload.get("schema_version")
    if (isinstance(schema_version, bool) or not isinstance(schema_version, int) or
            isinstance(expected_revision, bool) or not isinstance(expected_revision, int) or
            schema_version != expected_revision):
        _deny("revision_mismatch")
    if (repository != REPOSITORY or payload.get("repository") != repository):
        _deny("repository_mismatch")
    grant_pr = payload.get("pr")
    if (isinstance(pr, bool) or not isinstance(pr, int) or pr < 1 or
            isinstance(grant_pr, bool) or not isinstance(grant_pr, int) or grant_pr != pr):
        _deny("pr_mismatch")
    if not isinstance(head_sha, str) or not SHA.fullmatch(head_sha) or payload.get("head_sha") != head_sha:
        _deny("head_sha_mismatch")
    if (not isinstance(watched_uuids, (list, tuple)) or
            any(not isinstance(item, str) or not item for item in watched_uuids) or
            list(watched_uuids) != sorted(set(watched_uuids))):
        _deny("watched_uuids_mismatch")
    if payload.get("watched_uuids") != list(watched_uuids):
        _deny("watched_uuids_mismatch")
    if payload.get("issuer_role") != COO_ROLE or signer_role != COO_ROLE:
        _deny("wrong_issuer_role")
    if (not isinstance(signer_identity, str) or not signer_identity or
            payload.get("issuer") != signer_identity):
        _deny("wrong_issuer")
    if (not isinstance(reviewer_identity, str) or not reviewer_identity or
            reviewer_identity == signer_identity):
        _deny("independent_review_missing_or_self_authored")
    if approved_sha != head_sha or payload.get("approved_sha") != head_sha:
        _deny("independent_review_stale_or_missing")
    if (not isinstance(required_checks, dict) or not required_checks or
            any(value is not True for value in required_checks.values())):
        _deny("required_checks_missing_or_failed")
    if payload.get("required_checks") != required_checks:
        _deny("required_checks_mismatch")
    grant_id = payload.get("grant_id")
    if not isinstance(grant_id, str) or not grant_id:
        _deny("grant_id_missing")
    if not isinstance(revoked_ids, (list, tuple, set)):
        _deny("revocation_state_unavailable")
    if grant_id in revoked_ids:
        _deny("grant_revoked_or_revocation_unknown")
    current, starts, expires = _utc(now), _utc(payload.get("not_before")), _utc(payload.get("expires_at"))
    if starts >= expires:
        _deny("grant_window_invalid")
    if current < starts or current >= expires:
        _deny("grant_not_current")
    return {"admit": True, "grant_id": grant_id, "repository": repository,
            "pr": pr, "head_sha": head_sha, "watched_uuids": list(watched_uuids)}
