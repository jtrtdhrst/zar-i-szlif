"""Positive and adversarial tests for the dormant Product COO grant contract."""
import unittest

try:
    from . import coo_release_grant as gate
except ImportError:
    import coo_release_grant as gate

KEY = b"fixture-only-not-a-production-signing-key"
HEAD = "a" * 40
UUIDS = sorted([
    "k0vwdsjazxguvgmh4qixjgxn",
    "e8rnh91jkim7cladg7lqdmfu",
    "xevk2uwgf7lgbnflyvwkaoqp",
    "z4ikllc2j5zvhjr2tyloovmg",
    "cs847jiwtuq5rlm8ntjeohgf",
])
CHECKS = {"PR baseline": True, "Verify GitHub PR and main checkout": True}
NOW = "2026-12-11T18:00:00Z"


def grant(**changes):
    value = {
        "schema_version": 1,
        "grant_id": "product-grant-fixture-001",
        "issuer_role": "COO",
        "issuer": "trusted-coo-test-identity",
        "repository": gate.REPOSITORY,
        "pr": 463,
        "head_sha": HEAD,
        "watched_uuids": UUIDS.copy(),
        "approved_sha": HEAD,
        "required_checks": CHECKS.copy(),
        "not_before": "2026-12-11T17:00:00Z",
        "expires_at": "2026-12-11T19:00:00Z",
    }
    value.update(changes)
    value["signature"] = gate.sign_for_test(value, KEY)
    return value


def verify(payload=None, **overrides):
    args = {
        "repository": gate.REPOSITORY, "pr": 463, "head_sha": HEAD,
        "watched_uuids": UUIDS, "signer_role": "COO",
        "signer_identity": "trusted-coo-test-identity",
        "reviewer_identity": "independent-cto-test-identity",
        "approved_sha": HEAD, "required_checks": CHECKS,
        "security_hold": False, "now": NOW, "trust_key": KEY,
        "revoked_ids": (),
    }
    args.update(overrides)
    return gate.verify(grant() if payload is None else payload, **args)


class ProductCooGrantTests(unittest.TestCase):
    def denied(self, reason, payload=None, **kwargs):
        with self.assertRaises(gate.Denied) as caught:
            verify(payload, **kwargs)
        self.assertEqual(str(caught.exception), reason)

    def test_valid_exact_signed_contract_admits(self):
        result = verify()
        self.assertTrue(result["admit"])
        self.assertEqual(result["head_sha"], HEAD)
        self.assertEqual(result["watched_uuids"], UUIDS)

    def test_missing_or_invalid_key_and_signature_deny(self):
        self.denied("trust_key_unavailable", trust_key=None)
        self.denied("trust_key_unavailable", trust_key=b"")
        payload = grant()
        payload["head_sha"] = "b" * 40
        self.denied("signature_invalid", payload)
        payload = grant()
        del payload["signature"]
        self.denied("signature_missing_or_malformed", payload)

    def test_repository_pr_and_head_are_bound(self):
        self.denied("repository_mismatch", repository="other/repo")
        self.denied("repository_mismatch", grant(repository="other/repo"))
        self.denied("pr_mismatch", pr=464)
        self.denied("head_sha_mismatch", head_sha="b" * 40)
        self.denied("head_sha_mismatch", head_sha="not-a-sha")

    def test_complete_uuid_set_is_ordered_unique_and_exact(self):
        self.denied("watched_uuids_mismatch", watched_uuids=UUIDS[:-1])
        self.denied("watched_uuids_mismatch", watched_uuids=UUIDS + [UUIDS[0]])
        self.denied("watched_uuids_mismatch", watched_uuids=[None])
        self.denied("watched_uuids_mismatch", grant(watched_uuids=UUIDS[:-1]))

    def test_coo_identity_independent_review_and_head_required(self):
        self.denied("wrong_issuer_role", signer_role="Engineer")
        self.denied("wrong_issuer", signer_identity="other-coo")
        self.denied("independent_review_missing_or_self_authored",
                    reviewer_identity="trusted-coo-test-identity")
        self.denied("independent_review_stale_or_missing", approved_sha="b" * 40)
        self.denied("independent_review_stale_or_missing", grant(approved_sha="b" * 40))

    def test_required_contexts_must_be_passed_and_exact(self):
        self.denied("required_checks_missing_or_failed", required_checks=None)
        self.denied("required_checks_missing_or_failed", required_checks={"PR baseline": False})
        self.denied("required_checks_mismatch",
                    grant(required_checks={"Paperclip Review": True}))

    def test_hold_unknown_or_active_denies(self):
        self.denied("security_hold_active_or_unknown", security_hold=True)
        self.denied("security_hold_active_or_unknown", security_hold=None)

    def test_revocation_and_expiry_deny(self):
        self.denied("revocation_state_unavailable", revoked_ids=None)
        self.denied("grant_revoked_or_revocation_unknown",
                    revoked_ids=["product-grant-fixture-001"])
        self.denied("grant_not_current", grant(expires_at="2026-12-11T18:00:00Z"))
        self.denied("grant_not_current", grant(not_before="2026-12-11T18:01:00Z"))

    def test_malformed_timestamp_and_unknown_schema_deny(self):
        self.denied("timestamp_must_be_utc", grant(not_before="2026-12-11T17:00:00"))
        self.denied("revision_mismatch", grant(schema_version=2))

    def test_boolean_schema_revision_is_rejected(self):
        self.denied("revision_mismatch", grant(schema_version=True))

    def test_boolean_payload_pr_is_rejected(self):
        self.denied("pr_mismatch", grant(pr=True), pr=1)


if __name__ == "__main__":
    unittest.main()
