import copy
import unittest

from contract import evaluate


TRUST = {"trusted_check_app_id": 991122, "coo_key_id": "coo-key-v1"}
VALID = {
    "repository": "jtrtdhrst/zar-i-szlif",
    "head_sha": "a" * 40,
    "expected_head_sha": "a" * 40,
    "check_app_id": 991122,
    "signature_valid": True,
    "signer_key_id": "coo-key-v1",
    "authorization_valid": True,
    "authorization_unexpired": True,
    "authorization_not_revoked": True,
    "watched_uuids_match": True,
    "required_checks_pass": True,
    "independent_cto_approved": True,
    "security_hold_clear": True,
}


class ContractTests(unittest.TestCase):
    def test_complete_pinned_evidence_can_pass_in_isolated_contract_test(self):
        self.assertEqual(evaluate(VALID, **TRUST)["decision"], "ALLOW")

    def test_unarmed_live_default_denies(self):
        self.assertEqual(evaluate(VALID)["reason"], "UNARMED_TRUST_NOT_PROVISIONED")

    def test_missing_evidence_denies(self):
        self.assertEqual(evaluate({}, **TRUST)["reason"], "INCOMPLETE_EVIDENCE")

    def test_wrong_repository_denies(self):
        self.assertEqual(evaluate({**VALID, "repository": "attacker/repo"}, **TRUST)["reason"], "WRONG_REPOSITORY")

    def test_shared_or_forged_app_identity_denies(self):
        self.assertEqual(evaluate({**VALID, "check_app_id": 15368}, **TRUST)["reason"], "UNTRUSTED_CHECK_APP")

    def test_stale_head_denies(self):
        self.assertEqual(evaluate({**VALID, "expected_head_sha": "b" * 40}, **TRUST)["reason"], "STALE_HEAD")

    def test_forged_or_wrong_signer_denies(self):
        for change in ({"signature_valid": False}, {"signer_key_id": "other"}):
            with self.subTest(change=change):
                self.assertEqual(evaluate({**VALID, **change}, **TRUST)["decision"], "DENY")

    def test_missing_expired_revoked_grant_denies(self):
        for field in ("authorization_valid", "authorization_unexpired", "authorization_not_revoked"):
            with self.subTest(field=field):
                self.assertEqual(evaluate({**VALID, field: False}, **TRUST)["decision"], "DENY")

    def test_uuid_check_review_and_hold_each_deny(self):
        for field in ("watched_uuids_match", "required_checks_pass", "independent_cto_approved", "security_hold_clear"):
            with self.subTest(field=field):
                self.assertEqual(evaluate({**VALID, field: False}, **TRUST)["decision"], "DENY")

    def test_truthy_non_boolean_claims_do_not_pass(self):
        for field in ("signature_valid", "authorization_valid", "authorization_unexpired", "authorization_not_revoked", "watched_uuids_match", "required_checks_pass", "independent_cto_approved", "security_hold_clear"):
            with self.subTest(field=field):
                self.assertEqual(evaluate({**VALID, field: "true"}, **TRUST)["decision"], "DENY")

    def test_untrusted_input_is_not_mutated(self):
        evidence = copy.deepcopy(VALID)
        evaluate(evidence, **TRUST)
        self.assertEqual(evidence, VALID)


if __name__ == "__main__":
    unittest.main()
